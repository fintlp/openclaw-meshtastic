import { packetsThatFit } from "./airtime.js";
import { buildMeshtasticInboundContextParams } from "./inbound-context.js";
import { effectiveSendRateLimitConfig, fullPacketMs, resolveAccountAirtime } from "./airtime-limits.js";
import { resolveSessionSendRateLimitConfig } from "./session-rate-limit.js";
import { chargeInboundTurn, resolveTurnBudget, type AirtimeTurnLimits } from "./turn-budget.js";
import {
  createChannelInboundEnvelopeBuilderAsync,
  logInboundDrop,
  resolveInboundSessionEnvelopeContextAsync,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  channelIngressRoutes,
  createChannelIngressResolver,
  defineStableChannelIngressIdentity,
} from "openclaw/plugin-sdk/channel-ingress-runtime";
import { createChannelPairingController } from "openclaw/plugin-sdk/channel-pairing";
import {
  DEFAULT_DURABILITY_CONFIG,
  meshtasticDedupeKey,
  type DurabilityStore,
} from "./durability.js";
import {
  checkDmReplay,
  logDmReplayDrop,
  parseDmPacketId,
  recordDmAdmitted,
} from "./dm-replay.js";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  deliverFormattedTextWithAttachments,
  type OutboundReplyPayload,
} from "openclaw/plugin-sdk/reply-payload";
import { resolveAgentRoute } from "openclaw/plugin-sdk/routing";
import { cleanMeshText } from "./mesh-text.js";
import { enqueueSystemEvent } from "openclaw/plugin-sdk/system-event-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime";
import {
  GROUP_POLICY_BLOCKED_LABEL,
  resolveAllowlistProviderRuntimeGroupPolicy,
  resolveDefaultGroupPolicy,
  warnMissingProviderGroupPolicyFallbackOnce,
} from "openclaw/plugin-sdk/runtime-group-policy";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { ResolvedMeshtasticAccount } from "./accounts.js";
import {
  buildMeshtasticAllowlistCandidates,
  formatMeshtasticNodeId,
  normalizeMeshtasticAllowEntry,
} from "./normalize.js";
import {
  hasMeshtasticGroupToolPolicy,
  resolveMeshtasticEffectiveGroupMatch,
  resolveMeshtasticRequireMention,
} from "./policy.js";
import {
  consumePairingReplyBudget,
  evaluateIdentityGate,
  logIdentityGateDrop,
  manualEntryFor,
  ownerMeshNodeNums,
} from "./identity-gate.js";
import {
  acceptApprovalKey,
  approvalsMovedTo,
  checkApprovalKey,
  fingerprintOfDigest,
  forgetApprovalMoved,
  formatApprovalMovedNotice,
  hasApprovalKey,
  keySha256OfBase64,
  noteApprovalMoved,
  notePairingKey,
} from "./approval-keys.js";
import {
  formatUnconfirmedKeyAlert,
  formatWeakDmAlert,
  holdWeakDm,
  isWeakDmGrade,
  resolveWeakDmHoldMode,
  resolveWeakDmHoldTtlMs,
} from "./weak-dm-hold.js";
import { notifyOwnerInMainSession } from "./weak-dm-notify.js";
import { getMeshtasticRuntime } from "./runtime.js";
import { sendMessageMeshtastic } from "./send.js";
import { resolveChunkLimitBytes } from "./chunk-limit.js";
import { resolveMeshtasticDisableBlockStreaming } from "./block-streaming.js";
import { formatReactionNote, isOwnSentPacket } from "./tapback.js";
import { getNodeKeyPin, revalidateSignedIdentity } from "./node-book.js";
import type { CoreConfig, MeshtasticInboundMessage } from "./types.js";

const CHANNEL_ID = "meshtastic" as const;
type MeshtasticGroupPolicy = "open" | "allowlist" | "disabled";

const meshtasticIngressIdentity = defineStableChannelIngressIdentity({
  key: "meshtastic-node",
  normalizeEntry: normalizeMeshtasticAllowEntry,
  normalizeSubject: normalizeMeshtasticAllowEntry,
  sensitivity: "pii",
  isWildcardEntry: (entry) => normalizeMeshtasticAllowEntry(entry) === "*",
  resolveEntryId: ({ entryIndex }) => `meshtastic-entry-${entryIndex + 1}:node`,
});

function hasEntries(entries: Array<string | number> | undefined): boolean {
  return normalizeStringEntries(entries).some((entry) => normalizeMeshtasticAllowEntry(entry));
}

function createMeshtasticIngressSubject(message: MeshtasticInboundMessage) {
  const candidates = buildMeshtasticAllowlistCandidates(message.senderNodeNum);
  return {
    stableId: candidates[0] ?? formatMeshtasticNodeId(message.senderNodeNum),
    aliases: {
      "meshtastic-node": formatMeshtasticNodeId(message.senderNodeNum),
    },
  };
}

function routeDescriptorsForMeshtasticGroup(params: {
  isGroup: boolean;
  groupPolicy: MeshtasticGroupPolicy;
  groupAllowed: boolean;
  hasConfiguredGroups: boolean;
  groupEnabled: boolean;
  routeGroupAllowFrom: string[];
}) {
  if (!params.isGroup) {
    return [];
  }
  return channelIngressRoutes(
    params.groupPolicy === "allowlist" && {
      id: "meshtastic:channel",
      allowed: params.hasConfiguredGroups && params.groupAllowed,
      precedence: 0,
      matchId: "meshtastic-channel",
      blockReason: "channel_not_allowlisted",
    },
    !params.groupEnabled && {
      id: "meshtastic:channel-enabled",
      enabled: false,
      precedence: 10,
      blockReason: "channel_disabled",
    },
    hasEntries(params.routeGroupAllowFrom) && {
      id: "meshtastic:channel-sender",
      precedence: 20,
      senderPolicy: "replace",
      senderAllowFrom: params.routeGroupAllowFrom,
    },
  );
}

async function holdAndNotify(params: {
  message: MeshtasticInboundMessage;
  account: ResolvedMeshtasticAccount;
  runtime: RuntimeEnv;
  grade: string;
  core: { system?: unknown };
  /** Set when the DM is held for its key, not for weak encryption. */
  keySha256?: string;
}): Promise<void> {
  const { message, account, runtime, keySha256 } = params;
  const what = keySha256 ? "DM with an unconfirmed key" : "weak-encryption DM";
  try {
    const result = holdWeakDm({
      accountId: account.accountId,
      message,
      grade: params.grade,
      ...(keySha256 ? { unconfirmedKeySha256: keySha256 } : {}),
      ttlMs: resolveWeakDmHoldTtlMs(account.config.groupLog?.retentionHours),
    });
    if (result.status === "duplicate") {
      runtime.log?.(
        `meshtastic: ${what} from ${message.senderId} already held (packet ${message.messageId})`,
      );
      return;
    }
    if (result.status !== "held") {
      runtime.log?.(
        `meshtastic: drop ${what} from ${message.senderId} (hold ${result.status}, grade=${params.grade})`,
      );
      return;
    }
    const outcome = await notifyOwnerInMainSession({
      system: params.core.system,
      text: keySha256
        ? formatUnconfirmedKeyAlert(result.entry, pinnedKeyMatching(account.accountId, message.senderNodeNum, keySha256))
        : formatWeakDmAlert(result.entry, result.pendingForSender),
      contextKey: `meshtastic:weak-dm:${account.accountId}:${message.senderNodeNum}`,
      log: (line) => runtime.log?.(line),
    });
    runtime.log?.(
      `meshtastic: held ${what} from ${message.senderId} (grade=${params.grade} code=${result.entry.code} owner notice=${outcome})`,
    );
  } catch (err) {
    runtime.error?.(`meshtastic: ${what} hold failed, message dropped: ${String(err)}`);
  }
}

/** One log line and one owner notice per moved approval, until the new number is approved itself. */
async function reportMovedApproval(params: {
  message: MeshtasticInboundMessage;
  account: ResolvedMeshtasticAccount;
  config: CoreConfig;
  runtime: RuntimeEnv;
  core: { system?: unknown };
  movedFrom: number;
  storeAllowFrom: string[];
}): Promise<void> {
  const { message, account, runtime, movedFrom } = params;
  const to = message.senderNodeNum;
  const keySha256 = message.senderIdentity?.keySha256;
  const log = (line: string) => runtime.log?.(line);
  const approved = [...(account.config.allowFrom ?? []), ...params.storeAllowFrom].map((entry) =>
    normalizeMeshtasticAllowEntry(entry),
  );
  if (!keySha256) {
    return;
  }
  if (buildMeshtasticAllowlistCandidates(to).some((id) => approved.includes(id))) {
    // The new number is approved too: tie that approval to the same key, so it
    // stands on its own once the old entry is removed.
    acceptApprovalKey(account.accountId, to, keySha256, log, "moved");
    return;
  }
  if (!noteApprovalMoved(account.accountId, movedFrom, to, log)) {
    return;
  }
  const outcome = await notifyOwnerInMainSession({
    system: params.core.system,
    text: formatApprovalMovedNotice({
      accountId: account.accountId,
      from: movedFrom,
      to,
      keySha256,
      fromIsOwner: ownerMeshNodeNums(params.config).has(movedFrom),
    }),
    contextKey: `meshtastic:approval-moved:${account.accountId}:${to}`,
    log,
  });
  if (outcome === "failed") {
    forgetApprovalMoved(account.accountId, movedFrom, to, log);
  }
  log(
    `[${account.accountId}] meshtastic: approval of ${formatMeshtasticNodeId(movedFrom)} also covers its new ` +
      `number ${message.senderId} (same key fp=${fingerprintOfDigest(keySha256)}, firmware 2.8; owner notice=${outcome})`,
  );
}

/** The full key of the sender, when the keybook holds the one this packet was verified with. */
function pinnedKeyMatching(accountId: string, num: number, keySha256: string): string | undefined {
  const publicKey = getNodeKeyPin(accountId, num)?.publicKey;
  return publicKey && keySha256OfBase64(publicKey) === keySha256 ? publicKey : undefined;
}

/**
 * Approval key check (#35), after access admitted a DM. Only a sender that is
 * admitted by its number is checked: a "*" entry approves nobody in
 * particular, so an unlisted sender under it has no approval to take over.
 */
function resolveApprovalKeyVerdict(params: {
  message: MeshtasticInboundMessage;
  account: ResolvedMeshtasticAccount;
  config: CoreConfig;
  storeAllowFrom: string[];
  grade: string;
  ownerAcceptedKey: boolean;
  log: (line: string) => void;
}): { verdict: "ok" | "mismatch" | "unverified" } | { verdict: "unconfirmed"; keySha256: string } {
  const { message, account, log } = params;
  const num = message.senderNodeNum;
  if ((account.config.approvalIdentity ?? "key") !== "key") {
    return { verdict: "ok" };
  }
  const candidates = buildMeshtasticAllowlistCandidates(num);
  const lists = (entries: Array<string | number> | undefined, ids: string[]) =>
    (entries ?? []).some((entry) => ids.includes(normalizeMeshtasticAllowEntry(entry)));
  const paired = lists(params.storeAllowFrom, candidates);
  const approvedByNumber =
    paired ||
    lists(account.config.allowFrom, candidates) ||
    ownerMeshNodeNums(params.config).has(num) ||
    !lists(account.config.allowFrom, ["*"]);
  // A key-bound pkiManuallyVerified entry already passed the identity gate.
  if (!approvedByNumber || manualEntryFor(account.config.pkiManuallyVerified, num)?.key) {
    return { verdict: "ok" };
  }
  if (params.grade !== "pki-verified") {
    // Not proven at all. The weak-DM hold and commandIdentity decide, unless
    // this approval already has a key. dmIdentity "off" keeps its meaning.
    return {
      verdict:
        (account.config.dmIdentity ?? "known-keys") !== "off" && hasApprovalKey(account.accountId, num)
          ? "unverified"
          : "ok",
    };
  }
  const pin = getNodeKeyPin(account.accountId, num);
  const keySha256 = message.senderIdentity?.keySha256 ?? (pin ? keySha256OfBase64(pin.publicKey) : undefined);
  if (!keySha256) {
    return { verdict: "unverified" };
  }
  const verdict = checkApprovalKey({ accountId: account.accountId, num, keySha256, paired, log });
  if (verdict !== "unconfirmed") {
    return { verdict };
  }
  if (params.ownerAcceptedKey) {
    return { verdict: acceptApprovalKey(account.accountId, num, keySha256, log) ? "ok" : "mismatch" };
  }
  return { verdict, keySha256 };
}

/**
 * A node that got a new number with firmware 2.8 keeps the DM approval of its
 * old number, because the approval belongs to the key (approval-keys.ts).
 * Only for a PKI DM under that key; owner rights and channel rights stay with
 * the listed number.
 */
function resolveMovedApprovals(
  message: MeshtasticInboundMessage,
  account: ResolvedMeshtasticAccount,
  grade: string,
  log: (line: string) => void,
): {
  /** The old number among these entries, if any. */
  from: (entries: Array<string | number>) => number | undefined;
  /** The entries, plus the new number when they approve the old one. */
  extend: <T extends string | number>(entries: T[]) => Array<T | string>;
} {
  const keySha256 = message.senderIdentity?.keySha256;
  const nums =
    message.isGroup ||
    grade !== "pki-verified" ||
    !keySha256 ||
    (account.config.approvalIdentity ?? "key") !== "key"
      ? []
      : approvalsMovedTo({
          accountId: account.accountId,
          num: message.senderNodeNum,
          keySha256,
          accountConfig: account.config,
          log,
        });
  const from = (entries: Array<string | number>) => {
    const listed = new Set(entries.map((entry) => normalizeMeshtasticAllowEntry(entry)));
    return nums.find((num) => buildMeshtasticAllowlistCandidates(num).some((id) => listed.has(id)));
  };
  return {
    from,
    extend: (entries) =>
      from(entries) === undefined ? entries : [...entries, formatMeshtasticNodeId(message.senderNodeNum)],
  };
}

async function deliverMeshtasticReply(params: {
  payload: OutboundReplyPayload;
  cfg: CoreConfig;
  target: string;
  accountId: string;
  sendReply?: (target: string, text: string, replyToId?: string, sessionKey?: string) => Promise<void>;
  sessionKey?: string;
  statusSink?: (patch: { lastOutboundAt?: number }) => void;
}) {
  await deliverFormattedTextWithAttachments({
    payload: params.payload,
    send: async ({ text, replyToId }) => {
      if (params.sendReply) {
        if (params.sessionKey) {
          await params.sendReply(params.target, text, replyToId, params.sessionKey);
        } else {
          await params.sendReply(params.target, text, replyToId);
        }
      } else {
        await sendMessageMeshtastic(params.target, text, {
          cfg: params.cfg,
          accountId: params.accountId,
          sessionKey: params.sessionKey,
          replyTo: replyToId,
        });
      }
      params.statusSink?.({ lastOutboundAt: Date.now() });
    },
  });
}

/**
 * The airtime budget the inbound turn budget derives from: every answered
 * turn costs at least one packet, so the per-session send limit caps turns
 * per sender and the effective account send limit (which follows the airtime
 * budget) caps turns per account. With the packet limit off and the airtime
 * budget on, the account cap is the full-size packets that fit the budget.
 */
function airtimeTurnLimits(
  accountId: string,
  cfg: {
    sendRateLimit?: unknown;
    sessionSendRateLimit?: unknown;
    airtimeBudget?: unknown;
    textChunkLimit?: number;
  },
): AirtimeTurnLimits {
  const airtime = resolveAccountAirtime(accountId, cfg.airtimeBudget);
  const chunkLimitBytes = resolveChunkLimitBytes(cfg.textChunkLimit);
  const account = effectiveSendRateLimitConfig({ sendRateLimit: cfg.sendRateLimit, airtime, chunkLimitBytes });
  const session = resolveSessionSendRateLimitConfig(
    cfg.sessionSendRateLimit as Record<string, unknown> | undefined,
  );
  let accountLimit: AirtimeTurnLimits["account"];
  if (account.enabled) {
    accountLimit = { max: account.maxSends, windowMs: account.windowMs };
  } else if (airtime.budget.enabled) {
    accountLimit = {
      max: packetsThatFit(airtime.budget, airtime.budget.windowMs, fullPacketMs(airtime.radio, chunkLimitBytes)),
      windowMs: airtime.budget.windowMs,
    };
  }
  return {
    sender: session.enabled ? { max: session.maxSends, windowMs: session.windowMs } : undefined,
    account: accountLimit,
  };
}

export async function handleMeshtasticInbound(params: {
  message: MeshtasticInboundMessage;
  account: ResolvedMeshtasticAccount;
  config: CoreConfig;
  runtime: RuntimeEnv;
  myNodeNum?: number | null;
  sendReply?: (target: string, text: string, replyToId?: string, sessionKey?: string) => Promise<void>;
  statusSink?: (patch: { lastInboundAt?: number; lastOutboundAt?: number }) => void;
  /** Inbound durability store (#8). When present, session-bound frames are logged before dispatch and the cursor advances after the host accepts the turn. */
  durability?: DurabilityStore | null;
  /** Set when dispatching from the startup replay path: skips intake logging and binds dispatch marks to the stored event id. */
  replayOf?: number;
  /** The stored LOCAL receive time of a replayed event (for the agent-visible replay tag). */
  replayReceivedAt?: number;
  /**
   * Digest mode (groupMonitorMode "digest", port of openclaw-meshcore #7):
   * called for an admitted channel message instead of routing it to an agent
   * session. When set, the message never wakes a session.
   */
  onAdmittedGroup?: (message: MeshtasticInboundMessage) => void | Promise<void>;
  /** Digest mode: receives admitted channel reactions, which never go to onAdmittedGroup. */
  onAdmittedGroupReaction?: (message: MeshtasticInboundMessage) => void | Promise<void>;
  /**
   * Set only when the owner approved this held weak-encryption DM with
   * /meshtastic_approve. Skips the hold for this one message; every other
   * gate (identity, access, budgets) runs again with the current config.
   */
  weakDmApproved?: boolean;
  /** Set only when the owner accepted the key of this held DM (#35). */
  ownerAcceptedKey?: boolean;
}): Promise<void> {
  const { account, config, runtime } = params;
  // Hidden characters (Unicode tag characters, bidi controls, zero-width
  // characters) are removed before anything reads the text: the command
  // check, the durability row, the held-DM store and the agent. They can carry
  // instructions a model reads but a person never sees. Same cleaner as the
  // group log; visible text in every script and emoji stay as they are.
  const message: MeshtasticInboundMessage = { ...params.message, text: cleanMeshText(params.message.text ?? "") };
  const core = getMeshtasticRuntime();
  const pairing = createChannelPairingController({
    core,
    channel: CHANNEL_ID,
    accountId: account.accountId,
  });

  const rawBody = message.text?.trim() ?? "";
  if (!rawBody) {
    return;
  }

  params.statusSink?.({
    lastInboundAt: params.replayOf !== undefined ? Date.now() : message.timestamp,
  });

  // Identity gate (#33, ClawScan MCP07): BEFORE access resolution, pairing,
  // the durability probe and intake. A drop here has no side effects — no
  // pairing request, no reply, no intake, no agent route; a replayed forged
  // event dead-letters instead of looping. Pure function, same call in
  // monitor.ts — never a copy.
  const gate = evaluateIdentityGate({
    accountId: account.accountId,
    senderNodeNum: message.senderNodeNum,
    isGroup: message.isGroup,
    senderIdentity: message.senderIdentity,
    accountConfig: account.config,
    coreConfig: config,
    replay: params.replayOf !== undefined,
  });
  if (gate.action === "drop") {
    logIdentityGateDrop({
      accountId: account.accountId,
      senderNodeNum: message.senderNodeNum,
      senderId: message.senderId,
      isGroup: message.isGroup,
      decision: gate,
      log: (line) => runtime.log?.(line),
    });
    if (params.replayOf !== undefined) {
      params.durability?.deadLetter(
        account.accountId,
        params.replayOf,
        `identity-gate:${gate.reason ?? "unknown"}`,
      );
    }
    return;
  }

  const dmPolicy = account.config.dmPolicy ?? "pairing";
  const defaultGroupPolicy = resolveDefaultGroupPolicy(config);
  const { groupPolicy, providerMissingFallbackApplied } =
    resolveAllowlistProviderRuntimeGroupPolicy({
      providerConfigPresent: config.channels?.meshtastic !== undefined,
      groupPolicy: account.config.groupPolicy,
      defaultGroupPolicy,
    });
  warnMissingProviderGroupPolicyFallbackOnce({
    providerMissingFallbackApplied,
    providerKey: "meshtastic",
    accountId: account.accountId,
    blockedLabel: GROUP_POLICY_BLOCKED_LABEL.channel,
    log: (line) => runtime.log?.(line),
  });

  // Host-aware group map (#43): a single named account's explicit groups:{}
  // inherits root channels.meshtastic.groups. Admission, mention, tool-policy
  // presence, systemPrompt and skills all read this one match.
  const groupMatch = resolveMeshtasticEffectiveGroupMatch({
    cfg: config,
    account,
    target: message.target,
  });

  const allowTextCommands = core.channel.commands.shouldHandleTextCommands({
    cfg: config as OpenClawConfig,
    surface: CHANNEL_ID,
  });
  // Command authorization supplied by an allowlist must not become a mention
  // bypass after the identity gate has stripped command rights. Suppress text
  // commands in BOTH activation and ingress facts; final context flags below
  // remain unchanged. Explicit commandIdentity:"policy" keeps legacy behavior.
  const ingressAllowTextCommands = gate.suppressCommands ? false : allowTextCommands;
  const hasControlCommand = core.channel.text.hasControlCommand(rawBody, config as OpenClawConfig);
  const mentionRegexes = core.channel.mentions.buildMentionRegexes(config as OpenClawConfig);
  const wasMentioned = core.channel.mentions.matchesMentionPatterns(rawBody, mentionRegexes);
  const requireMention = message.isGroup
    ? resolveMeshtasticRequireMention({
        groupConfig: groupMatch.groupConfig,
        wildcardConfig: groupMatch.wildcardConfig,
      })
    : false;
  const routeGroupAllowFrom = normalizeStringEntries(
    groupMatch.groupConfig?.allowFrom?.length
      ? groupMatch.groupConfig.allowFrom
      : groupMatch.wildcardConfig?.allowFrom,
  );
  // Fail-closed (2026.10.27): with groupPolicy "allowlist" a channel message
  // must pass BOTH the channel gate and a sender gate. When neither
  // groupAllowFrom nor a per-group allowFrom names anyone, NOBODY is admitted.
  // Pre-2026.10.27 this combination silently became "open", letting every
  // sender on a listed public channel trigger the agent (the ClawHub audit
  // finding that produced this change).
  const accessGroupPolicy: MeshtasticGroupPolicy =
    groupPolicy === "open" &&
    (hasEntries(account.config.groupAllowFrom) || hasEntries(routeGroupAllowFrom))
      ? "allowlist"
      : groupPolicy;

  const moved = resolveMovedApprovals(message, account, gate.grade, (line) => runtime.log?.(line));
  let storeAllowFrom: string[] = [];
  const access = await createChannelIngressResolver({
    channelId: CHANNEL_ID,
    accountId: account.accountId,
    identity: meshtasticIngressIdentity,
    cfg: config as OpenClawConfig,
    readStoreAllowFrom: async () => {
      storeAllowFrom = await pairing.readAllowFromStore();
      return moved.extend(storeAllowFrom);
    },
  }).message({
    subject: createMeshtasticIngressSubject(message),
    conversation: {
      kind: message.isGroup ? "group" : "direct",
      id: message.target,
    },
    route: routeDescriptorsForMeshtasticGroup({
      isGroup: message.isGroup,
      groupPolicy,
      groupAllowed: groupMatch.allowed,
      hasConfiguredGroups: groupMatch.hasConfiguredGroups,
      groupEnabled:
        groupMatch.groupConfig?.enabled !== false && groupMatch.wildcardConfig?.enabled !== false,
      routeGroupAllowFrom,
    }),
    mentionFacts: message.isGroup
      ? {
          canDetectMention: true,
          wasMentioned,
          hasAnyMention: wasMentioned,
        }
      : undefined,
    dmPolicy,
    groupPolicy: accessGroupPolicy,
    policy: {
      groupAllowFromFallbackToAllowFrom: false,
      activation: {
        requireMention: message.isGroup && requireMention,
        allowTextCommands: ingressAllowTextCommands,
      },
    },
    allowFrom: account.config.allowFrom && moved.extend(account.config.allowFrom),
    groupAllowFrom: account.config.groupAllowFrom,
    command: {
      allowTextCommands: ingressAllowTextCommands,
      hasControlCommand,
    },
  });
  const commandAuthorized = access.commandAccess.authorized;

  // Replay path (#8): admission flipped while we were down (config changed).
  // The attempt was already counted at claim time; release the claim — the
  // event goes back to pending and dead-letters at maxDispatchAttempts.
  if (params.replayOf !== undefined && access.ingress.admission !== "dispatch") {
    params.durability?.releaseClaim(
      account.accountId,
      params.replayOf,
      `admission flipped on replay (${access.ingress.admission})`,
    );
    runtime.log?.(
      `meshtastic: replay event ${params.replayOf} no longer admitted (${access.ingress.admission}) — claim released`,
    );
    return;
  }

  // Approval key check (#35): before anything reaches a session, reactions
  // included. An approval without a key is held for the owner, never dropped
  // silently and never given to the agent.
  if (!message.isGroup && access.ingress.admission === "dispatch") {
    // A moved approval was already matched against its key.
    const movedFrom = moved.from([...(account.config.allowFrom ?? []), ...storeAllowFrom]);
    const approval =
      movedFrom !== undefined && !ownerMeshNodeNums(config).has(message.senderNodeNum)
        ? ({ verdict: "ok" } as const)
        : resolveApprovalKeyVerdict({
            message,
            account,
            config,
            storeAllowFrom,
            grade: gate.grade,
            ownerAcceptedKey: params.ownerAcceptedKey === true,
            log: (line) => runtime.log?.(line),
          });
    if (movedFrom !== undefined && approval.verdict === "ok") {
      await reportMovedApproval({ message, account, config, runtime, core, movedFrom, storeAllowFrom });
    }
    if (approval.verdict === "unconfirmed" && !message.reaction) {
      await holdAndNotify({ message, account, runtime, grade: gate.grade, core, keySha256: approval.keySha256 });
      if (params.replayOf !== undefined) {
        params.durability?.markDispatched(account.accountId, params.replayOf);
      }
      return;
    }
    if (approval.verdict !== "ok") {
      const reason = `approval-key-${approval.verdict}`;
      logIdentityGateDrop({
        accountId: account.accountId,
        senderNodeNum: message.senderNodeNum,
        senderId: message.senderId,
        isGroup: false,
        decision: { ...gate, action: "drop", reason },
        log: (line) => runtime.log?.(line),
      });
      if (params.replayOf !== undefined) {
        params.durability?.deadLetter(account.accountId, params.replayOf, `identity-gate:${reason}`);
      }
      return;
    }
  }

  // Tapback (#95): a reaction becomes a system event on the routed session,
  // read by the agent on its next turn. No turn, no reply, no pairing
  // challenge, no durability row. Same identity gate and access checks as a
  // message; an unadmitted sender's reaction is dropped.
  if (message.reaction) {
    if (access.ingress.admission !== "dispatch") {
      runtime.log?.(
        `meshtastic: drop reaction from ${message.senderId} (admission=${access.ingress.admission})`,
      );
      return;
    }
    if (message.isGroup && params.onAdmittedGroup) {
      // Digest mode: channel traffic never reaches an agent session, so a
      // reaction is not queued as a system event either, whatever message id
      // it claims to point at. The hook may write it to the group log.
      await params.onAdmittedGroupReaction?.(message);
      return;
    }
    const replyId = message.reaction.replyId;
    if (
      message.isGroup &&
      (replyId === undefined || !isOwnSentPacket(account.accountId, replyId))
    ) {
      // Group reactions only count when they point at the agent's own
      // message ("own" mode); others' tapbacks are channel noise.
      return;
    }
    const reactionRoute = resolveAgentRoute({
      cfg: config as OpenClawConfig,
      channel: CHANNEL_ID,
      accountId: account.accountId,
      peer: {
        kind: message.isGroup ? "group" : "direct",
        id: message.isGroup ? message.target : message.senderId,
      },
    });
    const queued = enqueueSystemEvent(
      formatReactionNote({
        emoji: message.reaction.emoji,
        senderId: message.senderId,
        replyToId: replyId !== undefined ? String(replyId) : undefined,
        isGroup: message.isGroup,
        target: message.target,
      }),
      {
        sessionKey: reactionRoute.sessionKey,
        contextKey: `meshtastic:reaction:${account.accountId}:${message.senderNodeNum}:${message.messageId}`,
        replace: true,
      },
    );
    runtime.log?.(
      `meshtastic: reaction from ${message.senderId}${replyId !== undefined ? ` on packet ${replyId}` : ""} ${queued ? "queued for the session" : "not queued"} (no agent turn)`,
    );
    return;
  }

  // Durability duplicate probe (#8): persistent dedupe collapses firmware
  // retransmissions and reconnect re-deliveries BEFORE any dispatch work.
  const store = params.durability ?? null;
  const dedupeKey = meshtasticDedupeKey({
    senderNodeNum: message.senderNodeNum,
    packetId: message.messageId,
  });
  // m7: a duplicate hit on a COMPLETE row is a drop; a hit on a pending /
  // inflight row is a redelivery we must dispatch (its first attempt failed).
  const existingDupe =
    store && params.replayOf === undefined
      ? store.findDuplicate(account.accountId, dedupeKey)
      : null;
  if (existingDupe && (existingDupe.state === "dispatched" || existingDupe.state === "dead")) {
    runtime.log?.(
      `meshtastic: drop duplicate inbound (sender ${message.senderId} packet ${message.messageId})`,
    );
    return;
  }
  const redeliverEventId = existingDupe?.id;

  if (access.ingress.admission === "pairing-required") {
    // Pairing identity gate (B1, review round 3): a pairing challenge costs
    // airtime and shares the agent send budget, so an unverified sender gets
    // none — a forged spray must not silence the agent or evict real
    // requests. No reply, no pairing request, no dispatch.
    if ((account.config.pairingIdentity ?? "verified") === "verified" && gate.grade !== "pki-verified") {
      logIdentityGateDrop({
        accountId: account.accountId,
        senderNodeNum: message.senderNodeNum,
        senderId: message.senderId,
        isGroup: false,
        decision: {
          action: "drop",
          reason: "pairing-unverified",
          suppressCommands: true,
          grade: gate.grade,
          ...(gate.keyFp ? { keyFp: gate.keyFp } : {}),
        },
        log: (line) => runtime.log?.(line),
      });
      if (params.replayOf !== undefined) {
        params.durability?.deadLetter(
          account.accountId,
          params.replayOf,
          "identity-gate:pairing-unverified",
        );
      }
      return;
    }
    await pairing.issueChallenge({
      senderId: message.senderId,
      senderIdLine: `Your Meshtastic node id: ${message.senderId}`,
      meta: {
        name: message.senderId,
        ...(message.senderIdentity?.keyFp ? { keyFp: message.senderIdentity.keyFp } : {}),
      },
      // The approval that follows is for the key that asked for the code.
      onCreated: () =>
        notePairingKey(
          account.accountId,
          message.senderNodeNum,
          gate.grade === "pki-verified" ? message.senderIdentity?.keySha256 : undefined,
          (line) => runtime.log?.(line),
        ),
      sendPairingReply: async (text) => {
        // Pairing replies carry their own budget (B1): even with
        // pairingIdentity "any" a spray can never consume the agent's.
        if (!consumePairingReplyBudget(account.accountId)) {
          logIdentityGateDrop({
            accountId: account.accountId,
            senderNodeNum: message.senderNodeNum,
            senderId: message.senderId,
            isGroup: false,
            decision: {
              action: "drop",
              reason: "pairing-budget",
              suppressCommands: true,
              grade: gate.grade,
              ...(gate.keyFp ? { keyFp: gate.keyFp } : {}),
            },
            log: (line) => runtime.log?.(line),
          });
          return;
        }
        await deliverMeshtasticReply({
          payload: { text },
          cfg: config,
          target: message.senderId,
          accountId: account.accountId,
          sendReply: params.sendReply,
          statusSink: params.statusSink,
        });
      },
      onReplyError: (err) => {
        runtime.error?.(`meshtastic: pairing reply failed for ${message.senderId}: ${String(err)}`);
      },
    });
    runtime.log?.(`meshtastic: drop DM sender ${message.senderId} (dmPolicy=${dmPolicy})`);
    return;
  }
  if (access.ingress.admission === "skip") {
    runtime.log?.(`meshtastic: drop channel ${message.target} (missing-mention)`);
    return;
  }
  if (access.ingress.admission !== "dispatch") {
    if (
      message.isGroup &&
      access.ingress.decisiveGateId === "command" &&
      access.commandAccess.shouldBlockControlCommand
    ) {
      logInboundDrop({
        log: (line) => runtime.log?.(line),
        channel: CHANNEL_ID,
        reason: "control command (unauthorized)",
        target: message.senderId,
      });
      return;
    }
    if (message.isGroup) {
      if (access.routeAccess.reason === "channel_not_allowlisted") {
        runtime.log?.(`meshtastic: drop channel ${message.target} (not allowlisted)`);
      } else if (access.routeAccess.reason === "channel_disabled") {
        runtime.log?.(`meshtastic: drop channel ${message.target} (disabled)`);
      } else {
        runtime.log?.(`meshtastic: drop group sender ${message.senderId} (policy=${groupPolicy})`);
      }
    } else {
      runtime.log?.(`meshtastic: drop DM sender ${message.senderId} (dmPolicy=${dmPolicy})`);
    }
    return;
  }

  // PKI mismatch admission is decided by the identity gate (#33) BEFORE
  // access resolution — nothing here re-checks it.

  // Digest mode hook: an admitted channel message is recorded in the group
  // log and does not wake a session. Digest traffic is not durability-logged:
  // the group-log file is its record. A replayed event (stored while the
  // account ran in session mode) is recorded and marked dispatched.
  if (message.isGroup && params.onAdmittedGroup) {
    await params.onAdmittedGroup(message);
    if (store && params.replayOf !== undefined) {
      store.markDispatched(account.accountId, params.replayOf);
    }
    return;
  }

  // Weak-encryption DM hold: a DM that did not arrive PKI-encrypted is not
  // given to the agent. It is held in memory, the owner is told in the main
  // session (without the text), and only an owner approval releases it.
  if (
    !message.isGroup &&
    !params.weakDmApproved &&
    resolveWeakDmHoldMode(account.config.weakDmHold) === "hold" &&
    isWeakDmGrade(gate.grade)
  ) {
    await holdAndNotify({ message, account, runtime, grade: gate.grade, core });
    if (store && params.replayOf !== undefined) {
      store.markDispatched(account.accountId, params.replayOf);
    }
    return;
  }

  // DM replay history (#93): the durability dedupe above covers 24 h. A
  // recorded DM re-sent on air later would otherwise pass again with the
  // original sender's identity, so admitted DMs are remembered by
  // (from, packet id) for 30 days and a repeat is dropped. Exempt: a replay
  // from the plugin's own durability store (replayOf) and a redelivery of a
  // pending durability row (redeliverEventId); both are the same frame
  // finishing its first delivery, not a new one. Checked before the turn
  // budget, so repeats never use up the real sender's turns. The code from
  // here to recordDmAdmitted() below must stay free of awaits, so two
  // concurrent copies cannot both pass. Channel messages keep the 24 h
  // durability window only.
  const dmPacketId = message.isGroup ? undefined : parseDmPacketId(message.messageId);
  const historyLog = (line: string) => runtime.log?.(line);
  if (
    dmPacketId !== undefined &&
    params.replayOf === undefined &&
    redeliverEventId === undefined
  ) {
    const seen = checkDmReplay({
      accountId: account.accountId,
      from: message.senderNodeNum,
      packetId: dmPacketId,
      log: historyLog,
    });
    if (seen.replay) {
      logDmReplayDrop({
        accountId: account.accountId,
        senderId: message.senderId,
        packetId: dmPacketId,
        firstAdmittedAt: seen.firstAdmittedAt,
        log: historyLog,
      });
      return;
    }
  }

  // Inbound turn budget (backlog row 9, port of openclaw-meshcore): cap
  // admitted agent turns per sender and per account. Live traffic only; a
  // replay was charged when it arrived. Over budget the message is dropped
  // before routing and durability intake: no turn, no reply, no airtime.
  if (params.replayOf === undefined) {
    const budgetDecision = chargeInboundTurn({
      accountId: account.accountId,
      senderKey: message.senderId,
      budget: resolveTurnBudget(account.config.inboundTurnBudget, airtimeTurnLimits(account.accountId, account.config)),
    });
    if (!budgetDecision.allowed) {
      if (budgetDecision.log) {
        runtime.log?.(
          `meshtastic: drop inbound turn (${budgetDecision.scope} budget) account=${account.accountId} sender ${message.senderId} retryAfterMs=${budgetDecision.retryAfterMs} (${budgetDecision.scope === "account" ? "further account budget drops are not logged in this window" : "further drops for this sender are not logged in this window"})`,
        );
      }
      return;
    }
  }

  const peerId = message.isGroup ? message.target : message.senderId;
  const route = resolveAgentRoute({
    cfg: config as OpenClawConfig,
    channel: CHANNEL_ID,
    accountId: account.accountId,
    peer: {
      kind: message.isGroup ? "group" : "direct",
      id: peerId,
    },
  });

  // OpenClaw's main group scope removes the group id from the session key;
  // the host then cannot invoke the group policy adapter for this turn. Do
  // not let a global default or binding override silently shed a configured
  // base OR sender restriction. Any authored sender map protects the group,
  // even when this particular sender has no matching entry.
  if (
    message.isGroup &&
    route.groupScope === "main" &&
    hasMeshtasticGroupToolPolicy(groupMatch)
  ) {
    runtime.log?.(
      "meshtastic: refuse group " +
        message.target +
        ' (groupScope="main" would shed its tool policy; set groupScope="per-group" in the effective binding or session config)',
    );
    if (params.replayOf !== undefined) {
      params.durability?.deadLetter(account.accountId, params.replayOf, "group-scope-main");
    }
    return;
  }

  // Remember the DM only now: one refused by the turn budget was not admitted
  // and may be sent again.
  if (dmPacketId !== undefined) {
    recordDmAdmitted({
      accountId: account.accountId,
      from: message.senderNodeNum,
      packetId: dmPacketId,
      verified:
        message.senderIdentity?.grade === "pki-verified" &&
        message.senderIdentity.firstContact !== true,
      log: historyLog,
    });
  }

  // Durability intake + claim (#8): session-bound frames are logged as
  // admitted (admission is decided above) and claimed with a lease BEFORE any
  // dispatch work. Attempts count at claim, so process deaths and crash loops
  // are bounded by maxDispatchAttempts.
  let durabilityEventId: number | undefined = params.replayOf ?? redeliverEventId;
  if (store && durabilityEventId === undefined) {
    const res = store.intake({
      accountId: account.accountId,
      dedupeKey,
      kind: message.isGroup ? "group" : "direct",
      peerId: message.isGroup ? message.target : message.senderId,
      senderLabel: message.senderId,
      senderTs: message.timestamp,
      body: rawBody,
      rawJson: JSON.stringify(message),
    });
    if (res.duplicate) {
      runtime.log?.(
        `meshtastic: drop duplicate inbound (sender ${message.senderId} packet ${message.messageId})`,
      );
      return;
    }
    if (res.id >= 0) {
      durabilityEventId = res.id;
    } else {
      // Partial store failure (review M-2): dispatch WITHOUT durability rather
      // than drop — persistence must never be a single point of failure.
      runtime.log?.("meshtastic: durability intake degraded — dispatching without persistence");
    }
  }
  // Live path claims its event (replay arrives pre-claimed by claimNext —
  // claiming twice would double-count the attempt).
  const durCfg = { ...DEFAULT_DURABILITY_CONFIG, ...account.config.durability };
  if (store && durabilityEventId !== undefined && params.replayOf === undefined) {
    const verdict = store.claim(
      account.accountId,
      durabilityEventId,
      durCfg.maxDispatchAttempts,
      durCfg.leaseMs,
    );
    if (verdict !== "claimed") {
      runtime.log?.(
        `meshtastic: inbound event ${durabilityEventId} not dispatched (claim: ${verdict})`,
      );
      return;
    }
  }

  const fromLabel = message.isGroup ? message.target : message.senderId;
  const { envelopeOptions, previousTimestamp } =
    await resolveInboundSessionEnvelopeContextAsync({
      cfg: config as OpenClawConfig,
      agentId: route.agentId,
      sessionKey: route.sessionKey,
    });
  const buildEnvelope = await createChannelInboundEnvelopeBuilderAsync({
    cfg: config as OpenClawConfig,
    route: { agentId: route.agentId, sessionKey: route.sessionKey },
  });
  const body = buildEnvelope({
    channel: "Meshtastic",
    from: fromLabel,
    timestamp: message.timestamp,
    body: rawBody,
    previousTimestamp,
    envelope: envelopeOptions,
  });

  const groupSystemPrompt = groupMatch.groupConfig?.systemPrompt?.trim() || undefined;

  // Sender identity (issue #7) rides the envelope as STRUCTURED channel
  // context — the same spoof-proof mechanism as the replay tag below — never
  // string-concatenated into the message text where a sender could forge it.
  // A replayed "signed" annotation (#90) is re-checked against the current
  // pin; a stale one is shown as psk-grade. Display only, like the grade.
  const senderIdentity =
    message.senderIdentity?.grade === "signed" && params.replayOf !== undefined
      ? revalidateSignedIdentity(account.accountId, message.senderNodeNum, message.senderIdentity)
      : message.senderIdentity;
  const structuredContext = [
    ...(senderIdentity
      ? [
          {
            label: "Meshtastic Sender Identity",
            source: "meshtastic",
            type: "mesh_sender_identity",
            payload: {
              grade: senderIdentity.grade,
              ...(senderIdentity.keyFp ? { keyFp: senderIdentity.keyFp } : {}),
              ...(senderIdentity.firstContact ? { firstContact: true } : {}),
              ...(senderIdentity.detail ? { detail: senderIdentity.detail } : {}),
            },
          },
        ]
      : []),
    // #83: tell the agent when a channel's key is publicly known, so it does
    // not treat a channel sender number as proof of identity.
    ...(message.isGroup && message.channelKey
      ? [
          {
            label: "Meshtastic Channel Key",
            source: "meshtastic",
            type: "mesh_channel_key",
            payload: {
              channel: message.meshChannel,
              key: message.channelKey,
              ...(message.channelKey === "public"
                ? {
                    detail:
                      "Publicly known key (default, simpleN or none): anyone in range can read this channel and post as any sender.",
                  }
                : {}),
            },
          },
        ]
      : []),
    ...(params.replayOf !== undefined
      ? [
          {
            label: "Meshtastic Replay",
            source: "meshtastic",
            type: "mesh_replay",
            payload: {
              replayed: true,
              receivedAt: params.replayReceivedAt ?? message.timestamp,
              senderTs: message.timestamp,
              replayedAt: Date.now(),
            },
          },
        ]
      : []),
  ];

  const ctxPayload = await core.channel.inbound.buildContext(
    buildMeshtasticInboundContextParams({
      message,
      accountId: route.accountId,
      agentId: route.agentId,
      sessionKey: route.sessionKey,
      peerId,
      body,
      rawBody,
      wasMentioned,
      commandAuthorized,
      suppressCommands: gate.suppressCommands === true,
      groupSystemPrompt,
      channelStructuredContext: structuredContext,
    }),
  );

  try {
    await core.channel.inbound.run({
    channel: CHANNEL_ID,
    accountId: account.accountId,
    raw: message,
    adapter: {
      ingest: () => ({
        id: message.messageId,
        timestamp: message.timestamp,
        rawText: rawBody,
        raw: message,
      }),
      classify: () => ({
        canStartAgentTurn: true,
        kind: "message" as const,
      }),
      resolveTurn: () => ({
        // Routed turn plan: the host resolves the session store, records the
        // inbound session and dispatches the reply itself.
        cfg: config as OpenClawConfig,
        channel: CHANNEL_ID,
        accountId: account.accountId,
        route: { agentId: route.agentId, sessionKey: route.sessionKey },
        ctxPayload,
        delivery: {
          deliver: async (payload) => {
            await deliverMeshtasticReply({
              payload,
              cfg: config,
              target: peerId,
              accountId: account.accountId,
              sessionKey: route.sessionKey,
              sendReply: params.sendReply,
              statusSink: params.statusSink,
            });
          },
          onError: (err, info) => {
            runtime.error?.(`meshtastic ${info.kind} reply failed: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
          },
        },
        replyPipeline: {},
        replyOptions: {
          // Meshtastic is plain text over LoRa; message_tool_only adds an internal
          // delivery hint to the agent prompt and expects visible sends via the
          // message tool, which does not fit this channel.
          sourceReplyDeliveryMode: "automatic",
          skillFilter: groupMatch.groupConfig?.skills,
          disableBlockStreaming: resolveMeshtasticDisableBlockStreaming(account.config),
        },
        record: {
          onRecordError: (err) => {
            runtime.error?.(`meshtastic: failed updating session meta: ${String(err)}`);
          },
        },
      }),
      // On the adapter, not on the resolved turn: the host ignores it there and
      // the durability row would stay inflight and replay after a restart.
      onFinalize: (result: {
        dispatched: boolean;
        admission?: { kind?: string };
        dispatchResult?: { deferredToActiveRun?: "steer" | "followup" } | null;
      }) => {
        if (!store || durabilityEventId === undefined) {
          return;
        }
        if (result.dispatchResult?.deferredToActiveRun === "followup") {
          // Queued behind a busy session: the host has ACCEPTED it into its
          // follow-up queue (review round-3 m6) — mark dispatched. Residual,
          // documented: the queue is in-memory, so a host crash before the
          // drain loses that one follow-up; no plugin can close that gap.
          runtime.log?.(
            `meshtastic: event ${durabilityEventId} accepted into the host follow-up queue`,
          );
          store.markDispatched(account.accountId, durabilityEventId);
          return;
        }
        if (result.dispatched && result.admission?.kind === "dispatch") {
          store.markDispatched(account.accountId, durabilityEventId);
        } else {
          store.releaseClaim(
            account.accountId,
            durabilityEventId,
            `turn not dispatched (${result.admission?.kind ?? "unknown"})`,
          );
        }
      },
    },
  });
  } catch (err) {
    if (store && durabilityEventId !== undefined) {
      store.releaseClaim(
        account.accountId,
        durabilityEventId,
        err instanceof Error ? err.message : String(err),
      );
    }
    throw err;
  }
}
