import { createHash } from "node:crypto";
import { resolveLoggerBackedRuntime } from "openclaw/plugin-sdk/extension-shared";
import { Types } from "@meshtastic/core";
import { resolveMeshtasticAccount } from "./accounts.js";
import {
  connectMeshtasticDevice,
  disconnectMeshtasticDevice,
  type MeshtasticDeviceHandle,
} from "./device-client.js";
import { isOutboundEcho, rememberOutboundEcho } from "./echo-dedupe.js";
import {
  appendGroupAlert,
  GROUP_ALERT_MAX_AGE_MS,
  GROUP_ALERT_MIN_VALID_TIME_MS,
  GroupAlertGate,
  pruneGroupAlertFeed,
  resolveGroupAlertPolicy,
} from "./group-alerts.js";
import {
  appendGroupLogEntryOnce,
  GROUP_LOG_PRUNE_INTERVAL_MS,
  MAX_LOGGED_REACTIONS_PER_HOUR,
  pruneGroupLog,
  ReactionLogGate,
  resolveGroupLogLimits,
} from "./group-log.js";
import { cleanMeshText } from "./mesh-text.js";
import { handleMeshtasticInbound } from "./inbound.js";
import { ChannelKeyTable, formatPublicChannelWarning } from "./channel-key.js";
import { mayLogGroupText, resolveOkToMqttPolicy } from "./ok-to-mqtt.js";
import { resolveMeshtasticEffectiveGroupMatch, resolveMeshtasticRuntimeGroupPolicy } from "./policy.js";
import { resetApprovalKey, syncApprovalKeysAtStart } from "./approval-keys.js";
import { registerWeakDmReleaser } from "./weak-dm-hold.js";
import { DEFAULT_DURABILITY_CONFIG, type DurabilityStore } from "./durability.js";
import {
  enqueueSystemEvent,
  resolveMainSessionKeyFromConfig,
} from "openclaw/plugin-sdk/system-event-runtime";
import {
  formatSensorAlert,
  resolveSensorAlertPolicy,
  SensorAlertGate,
} from "./sensor-alerts.js";
import { formatMeshtasticChannelTarget, formatMeshtasticNodeId } from "./normalize.js";
import {
  clearNodeKeyPin,
  flushNodeBookWrites,
  getNodeKeyPin,
  getNodeLongName,
  getRepinMarker,
  markNodeKeyManuallyVerified,
  meshtasticKeyBytesToBase64,
  observeNodeKey,
  pruneRepinMarkers,
  senderIdentityFromObservation,
  senderIdentityFromSignedClaim,
  setKeyEventSink,
  setRepinMarker,
  setNodeBookExpiryDays,
  subscribeNodeBook,
  type NodeKeyObservation,
} from "./node-book.js";
import {
  evaluateIdentityGate,
  firmwareStartupLine,
  identityGateStartupLines,
  logIdentityGateDrop,
} from "./identity-gate.js";
import { parseManualVerificationEntry, parseMeshtasticNodeNum } from "./normalize.js";
import { installUnknownVariantGuard } from "./unknown-variant-guard.js";
import { formatMeshtasticEndpoint } from "./transport.js";
import type { RuntimeEnv } from "./runtime-api.js";
import { getMeshtasticRuntime } from "./runtime.js";
import { resolveLinkWatchdogMs, startLinkWatchdog } from "./link-watchdog.js";
import { TapbackMarks, isReactionEmoji, tapbackFromDecoded } from "./tapback.js";
import {
  clearChannelInfo,
  formatChannelInfoSummary,
  listChannelInfo,
  recordChannelInfo,
} from "./channel-info.js";
import { readXeddsaSigned } from "./unknown-fields.js";
import type { CoreConfig, MeshtasticInboundMessage, MeshtasticSenderIdentity } from "./types.js";
import { collectStationHistory } from "./station-history-source.js";
import { resolveStationHistoryDays, startStationHistory } from "./station-history.js";
import { collectRadioReadings, resolveRadioAlertPolicy } from "./radio-alerts-source.js";
import { startRadioAlerts } from "./radio-alerts.js";
import { noteLinkState } from "./link-state.js";

type MeshtasticMonitorOptions = {
  accountId?: string;
  config?: CoreConfig;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  statusSink?: (patch: {
    lastInboundAt?: number;
    lastOutboundAt?: number;
    lastError?: string;
    connected?: boolean;
    lastConnectedAt?: number;
    lastEventAt?: number;
    lastTransportActivityAt?: number;
  }) => void;
  onMessage?: (
    message: MeshtasticInboundMessage,
    handle: MeshtasticDeviceHandle,
  ) => void | Promise<void>;
  /** Inbound durability store (#8); replay runs once after connect. */
  durability?: DurabilityStore | null;
};

function channelIndexFromPacket(channel: number): number {
  if (Number.isFinite(channel) && channel >= 0 && channel <= 7) {
    return channel;
  }
  return 0;
}

function statusName(status: unknown): string {
  return typeof status === "number"
    ? (Types.DeviceStatusEnum[status] ?? String(status))
    : String(status);
}

/** Inbound log line — message body only when logInboundMessageContent is enabled. */
export function formatInboundLogLine(params: {
  accountId: string;
  message: MeshtasticInboundMessage;
  logMessageContent: boolean;
}): string {
  const kind = params.message.isGroup ? "group" : "dm";
  // Sender-identity grade (issue #7) rides the metadata line — fingerprint
  // only, never a full key, and never message content.
  const identity = params.message.senderIdentity;
  const identityTag = identity
    ? ` identity=${identity.grade}${identity.grade !== "psk-grade" && identity.keyFp ? `(${identity.keyFp})` : ""}`
    : "";
  const meta = `[${params.accountId}] inbound ${kind} from ${params.message.senderId} on ${params.message.target} id=${params.message.messageId}${identityTag}`;
  if (!params.logMessageContent) {
    return `${meta} (${params.message.text.length} chars)`;
  }
  return `${meta}: ${cleanMeshText(params.message.text).replace(/\s+/g, " ").slice(0, 80)}`;
}

type MeshtasticPacket = {
  id: number;
  rxTime: Date;
  type: "broadcast" | "direct";
  from: number;
  to: number;
  channel: number;
  data: string;
};

type SensorPacket = {
  id: number;
  from: number;
  channel?: number;
  data?: Uint8Array;
};

/** Below this (2020-09-13) the radio had no clock; firmware 2.8 then omits rx_time. */
const MIN_PLAUSIBLE_RX_TIME_MS = 1_600_000_000_000;

/** Receive time from the radio, or now when the radio did not know the time. */
function receivedAtMs(rxTime: Date | undefined): number {
  const at = rxTime?.getTime?.();
  return at !== undefined && at >= MIN_PLAUSIBLE_RX_TIME_MS ? at : Date.now();
}

export function buildInboundMessage(params: {
  packet: MeshtasticPacket;
  myNodeNum: number | null;
  /** Structured sender-identity annotation (issue #7) — attached to the message, never to its text. */
  senderIdentity?: MeshtasticSenderIdentity;
}): MeshtasticInboundMessage | null {
  const text = params.packet.data?.trim() ?? "";
  if (!text) {
    return null;
  }
  if (params.packet.from === 0) {
    return null;
  }
  if (params.myNodeNum !== null && params.packet.from === params.myNodeNum) {
    return null;
  }
  if (isOutboundEcho(text)) {
    return null;
  }

  const meshChannel = channelIndexFromPacket(params.packet.channel);
  const senderId = formatMeshtasticNodeId(params.packet.from);
  const isGroup = params.packet.type === "broadcast";
  const target = isGroup ? formatMeshtasticChannelTarget(meshChannel) : senderId;

  if (!isGroup && params.myNodeNum !== null && params.packet.to !== params.myNodeNum) {
    return null;
  }

  return {
    messageId: String(params.packet.id),
    target,
    senderNodeNum: params.packet.from,
    senderId,
    ...(params.senderIdentity ? { senderIdentity: params.senderIdentity } : {}),
    text,
    timestamp: receivedAtMs(params.packet.rxTime),
    isGroup,
    meshChannel,
    replyToId: String(params.packet.id),
  };
}

/**
 * Monitor the Meshtastic device for inbound messages.
 *
 * The returned promise **stays pending** while the device is connected and
 * **rejects** when the device disconnects (or the abort signal fires). This
 * lets the gateway's health-monitor detect the failure and restart the channel
 * cleanly instead of getting stuck in a "stopped" loop.
 */
export function monitorMeshtasticProvider(
  opts: MeshtasticMonitorOptions,
): Promise<{ stop: () => void }> {
  const core = getMeshtasticRuntime();
  const cfg = opts.config ?? (core.config.current() as CoreConfig);
  const account = resolveMeshtasticAccount({
    cfg,
    accountId: opts.accountId,
  });

  const runtime: RuntimeEnv = resolveLoggerBackedRuntime(
    opts.runtime,
    core.logging.getChildLogger(),
  );

  if (!account.configured) {
    return Promise.reject(
      new Error(
        account.transport === "serial"
          ? `Meshtastic is not configured for account "${account.accountId}" (need serialPath in channels.meshtastic).`
          : `Meshtastic is not configured for account "${account.accountId}" (need host in channels.meshtastic).`,
      ),
    );
  }

  const logger = core.logging.getChildLogger({
    channel: "meshtastic",
    accountId: account.accountId,
  });
  const logMessageContent = account.config.logInboundMessageContent === true;

  // --- Start the async work and return a promise that settles on disconnect / abort ---
  // Set once the connection exists. A throw anywhere later in startup (after
  // the link watchdog and the listeners are live) must release them and the
  // node's client slot, or an orphaned watchdog could later end the next,
  // healthy connection.
  let cleanupOnStartupError: (() => void) | null = null;
  noteLinkState(account.accountId, false);
  return (async () => {
    const handle = await connectMeshtasticDevice({
      accountId: account.accountId,
      transport: account.transport,
      host: account.host,
      port: account.port,
      tls: account.tls,
      serialPath: account.serialPath,
      baudRate: account.baudRate,
      autoConfigure: false,
    });

    // Issue #25: downgrade the library's unknown-packet throw (e.g. portnum
    // 36 NODE_STATUS_APP from firmware 2.7.x) to a DEBUG line before it can
    // surface as a library ERROR through the stream path.
    installUnknownVariantGuard(handle.device, logger, account.accountId);

    const allowedChannels = new Set(account.config.channels ?? [0]);
    // A new connection replays the node's channels; forget the old ones.
    clearChannelInfo(account.accountId);
    const unsubscribers: Array<() => void> = [];

    // Identity gate (#33): node ids on the manual-verification list (either
    // entry form). Live-created pins for these nodes get the operator mark
    // immediately (see the provenance hook below) — the id-only gate rule
    // requires the mark, and waiting for the next restart would strand a
    // verified contact and its continuity DMs.
    const manualVerifyNums = new Set<number>();
    for (const entry of account.config.pkiManuallyVerified ?? []) {
      const parsed = parseManualVerificationEntry(String(entry));
      if (parsed) {
        manualVerifyNums.add(parsed.num);
      }
    }
    const markIfManualListed = (num: number) => {
      if (manualVerifyNums.has(num)) {
        markNodeKeyManuallyVerified(account.accountId, num);
      }
    };


    // Node book (#15): passive, zero airtime. Subscribed before configure()
    // so the node database the radio replays on connect is captured.
    setNodeBookExpiryDays(account.accountId, account.config.nodeBookExpiryDays);
    unsubscribers.push(
      ...subscribeNodeBook(
        account.accountId,
        handle.device.events as unknown as Record<string, unknown>,
      ),
    );

    // Gateway radio firmware (DeviceMetadata) feeds the CVE-2025-53627
    // startup warning (#33). Optional: some transports may not surface the
    // event; a late arrival still gets its line.
    let gatewayFirmwareVersion: string | undefined;
    let startupLinesEmitted = false;
    const emitStartupLines = () => {
      startupLinesEmitted = true;
      for (const { line } of identityGateStartupLines({
        accountId: account.accountId,
        accountConfig: account.config,
        coreConfig: cfg,
      })) {
        console.log(line);
      }
      const fwLine = firmwareStartupLine(account.accountId, gatewayFirmwareVersion);
      if (fwLine) {
        console.log(fwLine);
      }
    };
    const metadataEvent = (
      handle.device.events as unknown as Record<string, unknown>
    ).onDeviceMetadataPacket as
      | {
          subscribe?: (
            fn: (meta: { from?: unknown; data?: { firmwareVersion?: unknown } }) => void,
          ) => (() => void) | void;
        }
      | undefined;
    if (typeof metadataEvent?.subscribe === "function") {
      const unsub = metadataEvent.subscribe((meta) => {
        // Local FromRadio.metadata only (from = 0 in @meshtastic/core 2.6.7).
        // Remote ADMIN_APP metadata responses fire the same event with the
        // sender's node number and must not set the gateway version (#91).
        if (meta?.from !== 0) {
          return;
        }
        if (typeof meta?.data?.firmwareVersion !== "string") {
          return;
        }
        const isNew = gatewayFirmwareVersion === undefined;
        gatewayFirmwareVersion = meta.data.firmwareVersion;
        if (startupLinesEmitted && isNew) {
          const fwLine = firmwareStartupLine(account.accountId, gatewayFirmwareVersion);
          if (fwLine) {
            console.log(fwLine);
          }
        }
      });
      if (typeof unsub === "function") {
        unsubscribers.push(unsub);
      }
    }

    // Key book (#7): mismatches and pin evictions are security events. They
    // go through console.log, not the child logger — the child logger's info
    // lines never reach gateway.log (see the inbound-line comment below).
    setKeyEventSink((line) => console.log(line));

    // Operator re-pin (key rotation remediation, issue #7): clear the stored
    // pins for configured nodes BEFORE the connect replay, so the replay (or
    // the node's next advert) re-pins the rotated key. IDEMPOTENT: a node
    // whose pin was already re-learned after the last re-pin is skipped, so a
    // transient reconnect never re-opens first-seen. Markers for nodes that
    // are no longer listed are pruned, which re-arms a later re-addition.
    const repinNums = new Set<number>();
    for (const entry of account.config.pkiRepin ?? []) {
      const num = parseMeshtasticNodeNum(String(entry));
      if (num === undefined) {
        logger.debug?.(
          `[${account.accountId}] pkiRepin entry ${JSON.stringify(entry)} is not a node id — ignored`,
        );
        continue;
      }
      repinNums.add(num);
      const marker = getRepinMarker(account.accountId, num);
      const currentPin = getNodeKeyPin(account.accountId, num);
      if (marker !== undefined && currentPin && currentPin.firstSeenAt >= marker) {
        logger.debug?.(
          `[${account.accountId}] pkiRepin: pin for ${formatMeshtasticNodeId(num)} was already ` +
            `re-learned after the last re-pin — nothing to clear`,
        );
        continue;
      }
      const clearedFp = clearNodeKeyPin(account.accountId, num);
      resetApprovalKey(account.accountId, num, (line) => console.log(line));
      setRepinMarker(account.accountId, num, Math.floor(Date.now() / 1000));
      console.log(
        clearedFp
          ? `[${account.accountId}] pkiRepin: cleared key pin for ${formatMeshtasticNodeId(num)} (was fp=${clearedFp}); next observed key re-pins (TOFU)`
          : `[${account.accountId}] pkiRepin: no stored pin for ${formatMeshtasticNodeId(num)} (nothing to clear)`,
      );
    }
    pruneRepinMarkers(account.accountId, repinNums);

    // Approval keys (#35): before configure(), so a key the node reports or
    // the mesh sends from here on never counts as known.
    const approvalsWithoutKey = syncApprovalKeysAtStart({
      accountId: account.accountId,
      accountConfig: account.config,
      coreConfig: cfg,
      log: (line) => console.log(line),
    });
    if (approvalsWithoutKey.length > 0 && (account.config.approvalIdentity ?? "key") === "key") {
      const shown = approvalsWithoutKey.slice(0, 10).map(formatMeshtasticNodeId).join(", ");
      const more = approvalsWithoutKey.length > 10 ? ` and ${approvalsWithoutKey.length - 10} more` : "";
      console.log(
        `[${account.accountId}] meshtastic: approved node(s) without a confirmed key: ${shown}${more}. ` +
          "Their next PKI DM is held until the owner accepts the key with /meshtastic_approve",
      );
    }

    // Packet provenance map (issue #7), keyed by (from, id) — NEVER by bare
    // packet id: ids are per-node rolling counters, unique to neither sender
    // nor time. The library dispatches the raw onMeshPacket synchronously
    // BEFORE the typed events (verified in @meshtastic/core 2.6.7
    // handleMeshPacket), so the entry for a packet exists by the time its
    // typed event is graded; the (from, id) key keeps that correct even if a
    // future library refactor breaks the ordering invariant. Bounded LRU.
    type PacketProvenance = {
      pkiEncrypted: boolean;
      publicKey?: string;
      observation?: NodeKeyObservation;
      /** MeshPacket.xeddsa_signed (field 22, firmware 2.8+), read from unknown fields (#90). */
      xeddsaSigned?: boolean;
    };
    const PROVENANCE_MAX_ENTRIES = 2000;
    const packetProvenance = new Map<string, PacketProvenance>();
    const provenanceKey = (from: number, id: number) => `${from}:${id}`;
    const recordProvenance = (from: number, id: number, prov: PacketProvenance) => {
      const key = provenanceKey(from, id);
      packetProvenance.delete(key); // refresh recency
      packetProvenance.set(key, prov);
      if (packetProvenance.size > PROVENANCE_MAX_ENTRIES) {
        const oldest = packetProvenance.keys().next().value;
        if (oldest !== undefined) {
          packetProvenance.delete(oldest);
        }
      }
    };
    const senderIdentityFor = (
      from: number,
      id: number,
      isBroadcast: boolean,
    ): MeshtasticSenderIdentity => {
      const key = provenanceKey(from, id);
      const prov = packetProvenance.get(key);
      if (prov) {
        // Consume the entry: a grade is never re-read by a later packet that
        // recycles the same (from, id). One packet, one graded read.
        packetProvenance.delete(key);
      }
      if (prov && !prov.pkiEncrypted && prov.xeddsaSigned && isBroadcast) {
        // #90: the node verified an XEdDSA signature on this broadcast. Shown
        // as "signed" only with key continuity from the keybook; annotation
        // only, the identity gate grants nothing for it.
        return senderIdentityFromSignedClaim(account.accountId, from);
      }
      if (!prov || !prov.pkiEncrypted) {
        // Channel-PSK or cleartext provenance: convenience-grade identity.
        return { grade: "psk-grade" };
      }
      if (!prov.publicKey || !prov.observation) {
        // A decoded pki_encrypted packet without sender-key provenance is
        // anomalous (firmware 2.5+ always stamps it after a PKI decrypt) —
        // surfaced as mismatch, never verified.
        return { grade: "mismatch", detail: "pki_encrypted packet without public-key provenance" };
      }
      const identity = senderIdentityFromObservation(prov.observation);
      // Replay revalidation evidence (release review): persist the digest of
      // the key that authenticated THIS packet, so a queued message can be
      // re-checked against the current anchor after a restart.
      identity.keySha256 = createHash("sha256")
        .update(Buffer.from(prov.publicKey, "base64"))
        .digest("hex");
      return identity;
    };

    // Which channel indices use a public key (default, simpleN or none), as
    // the node reports them (#83). Read by the group log OK-to-MQTT policy (a
    // channel with no class yet counts as public there, fail closed), the
    // inbound context and the public-channel warning.
    const channelKeys = new ChannelKeyTable();
    const channelIsPublic = (index: number): boolean | undefined => {
      const keyClass = channelKeys.classOf(index);
      return keyClass === undefined ? undefined : keyClass === "public";
    };
    // Warn once per connection for each public channel that groupPolicy
    // admits. Sender allowlists on such a channel only match node numbers,
    // which anyone in range can claim.
    const warnedPublicChannels = new Set<number>();
    const groupPolicyForWarning = account.config.groupPolicy ?? "disabled";
    const channelIsAdmitted = (index: number): boolean => {
      if (groupPolicyForWarning === "disabled" || !allowedChannels.has(index)) {
        return false;
      }
      const match = resolveMeshtasticEffectiveGroupMatch({
        cfg,
        account,
        target: formatMeshtasticChannelTarget(index),
      });
      if (match.groupConfig?.enabled === false || match.wildcardConfig?.enabled === false) {
        return false;
      }
      return groupPolicyForWarning === "open" || (match.hasConfiguredGroups && match.allowed);
    };
    const warnPublicAdmittedChannels = () => {
      for (const index of channelKeys.indices()) {
        if (warnedPublicChannels.has(index) || channelKeys.classOf(index) !== "public") {
          continue;
        }
        if (!channelIsAdmitted(index)) {
          continue;
        }
        warnedPublicChannels.add(index);
        console.warn(formatPublicChannelWarning(account.accountId, index));
      }
    };
    // Sender bitfield per decoded packet, keyed by (from, id) like the
    // provenance map. Bounded; read (not consumed) by the digest hook, which
    // dedupes on its own.
    const BITFIELD_MAX_ENTRIES = 2000;
    const packetBitfields = new Map<string, number | undefined>();
    const groupsDisabled = resolveMeshtasticRuntimeGroupPolicy({ cfg, account }) === "disabled";
    const recordBitfield = (from: number, id: number, bitfield: number | undefined) => {
      const key = `${from}:${id}`;
      packetBitfields.delete(key);
      packetBitfields.set(key, bitfield);
      if (packetBitfields.size > BITFIELD_MAX_ENTRIES) {
        const oldest = packetBitfields.keys().next().value;
        if (oldest !== undefined) {
          packetBitfields.delete(oldest);
        }
      }
    };

    // Channel settings refresh liveness and record whether each channel uses a
    // public key (for the group log OK-to-MQTT policy). The node decrypts its
    // own channels on every transport, so the plugin keeps no channel keys (#89).
    unsubscribers.push(
      handle.device.events.onChannelPacket.subscribe(
        (channel: { index?: number; role?: number; settings?: { psk?: Uint8Array } }) => {
          opts.statusSink?.({
            lastEventAt: Date.now(),
            lastTransportActivityAt: Date.now(),
          });
          // #90: role, name and AES-CCM flag (use_aead) for status and the
          // channel directory. Display only; never the key.
          recordChannelInfo(account.accountId, channel);
          channelKeys.set(channel.index ?? 0, channel.role, channel.settings?.psk);
          try {
            warnPublicAdmittedChannels();
          } catch (err) {
            logger.debug?.(
              `[${account.accountId}] public-channel check failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        },
      ),
    );

    // Detection-sensor alerts (#85), off by default: a DETECTION_SENSOR_APP
    // packet from a listed node becomes a system note in the main agent
    // session. No agent turn, no reply, nothing on air. Errors stay here.
    const sensorAlertPolicy = resolveSensorAlertPolicy(account.config.sensorAlerts);
    const sensorEvents = (
      handle.device.events as {
        onDetectionSensorPacket?: { subscribe: (fn: (packet: SensorPacket) => void) => () => void };
      }
    ).onDetectionSensorPacket;
    if (sensorAlertPolicy.enabled && sensorEvents) {
      const sensorGate = new SensorAlertGate(sensorAlertPolicy);
      unsubscribers.push(
        sensorEvents.subscribe((packet: SensorPacket) => {
          try {
            if (!packet || typeof packet.from !== "number" || packet.from === handle.myNodeNum) {
              return;
            }
            const nodeId = formatMeshtasticNodeId(packet.from);
            const decision = sensorGate.decide(packet.from, packet.id);
            if (decision !== "deliver") {
              logger.debug?.(`[${account.accountId}] sensor packet ${packet.id} from ${nodeId}: ${decision}`);
              return;
            }
            const note = formatSensorAlert({ nodeNum: packet.from, channel: packet.channel ?? 0 });
            const queued = enqueueSystemEvent(note, {
              sessionKey: resolveMainSessionKeyFromConfig(),
              contextKey: `meshtastic:sensor:${account.accountId}:${packet.from}`,
              replace: true,
            });
            console.log(
              `[${account.accountId}] sensor alert from ${nodeId} ${queued ? "queued for the main session" : "not queued"} (no agent turn)`,
            );
          } catch (err) {
            logger.debug?.(
              `[${account.accountId}] sensor alert failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }),
      );
    } else if (sensorAlertPolicy.enabled) {
      console.warn(`[${account.accountId}] sensorAlerts is on, but this Meshtastic library has no detection sensor events`);
    }

    // Shared dispatch path for live intake and durability replay (#8, m4):
    // one builder, identical params, channel filter applied in both modes.
    const dmSendReply = async (target: string, text: string, replyToId?: string, sessionKey?: string) => {
      const { sendMessageMeshtastic } = await import("./send.js");
      await sendMessageMeshtastic(target, text, {
        cfg,
        accountId: account.accountId,
        replyTo: replyToId,
        deviceHandle: handle,
        sessionKey,
      });
      rememberOutboundEcho(text);
      opts.statusSink?.({ lastOutboundAt: Date.now() });
      core.channel.activity.record({
        channel: "meshtastic",
        accountId: account.accountId,
        direction: "outbound",
      });
    };

    const durCfg = { ...DEFAULT_DURABILITY_CONFIG, ...account.config.durability };

    // Digest mode (default, port of openclaw-meshcore #7): admitted channel
    // messages go to the group log and never wake an agent session. A write
    // failure is logged and swallowed so a full disk can never reach the
    // gateway process.
    const groupMonitorMode = account.config.groupMonitorMode ?? "digest";
    const groupLogLimits = resolveGroupLogLimits(account.config.groupLog);
    const okToMqttPolicy = resolveOkToMqttPolicy(account.config.groupLog);
    if (groupMonitorMode === "digest") {
      try {
        pruneGroupLog(account.accountId, groupLogLimits);
      } catch (err) {
        console.error(
          `[${account.accountId}] meshtastic group digest prune failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    // Keyword alerts (#133), off by default: a logged group text that matches
    // a keyword is appended to the alert feed for an owner automation to
    // forward. Nothing is sent from here. Errors stay here.
    const groupAlertPolicy = resolveGroupAlertPolicy(account.config.groupAlerts);
    const groupAlertGate = groupAlertPolicy.enabled ? new GroupAlertGate(groupAlertPolicy) : undefined;
    let lastAlertFeedPrune = 0;
    const pruneAlertFeed = () => {
      try {
        pruneGroupAlertFeed(account.accountId, groupLogLimits.retentionHours);
      } catch (err) {
        logger.debug?.(
          `[${account.accountId}] group alert feed prune failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      lastAlertFeedPrune = Date.now();
    };
    if (groupMonitorMode === "digest") {
      pruneAlertFeed();
    }
    const groupAlertHook = (admitted: MeshtasticInboundMessage, ts: string, name?: string) => {
      if (!groupAlertGate) {
        return;
      }
      try {
        if (Date.now() - lastAlertFeedPrune >= GROUP_LOG_PRUNE_INTERVAL_MS) {
          pruneAlertFeed();
        }
        // Stored messages the radio hands over on connect are logged, but an
        // alert is for news: skip texts the radio received more than 10
        // minutes ago (rxTime from the radio; 0 or a missing clock counts as
        // now). They would otherwise use up the hourly cap at every connect.
        const rxAt = admitted.timestamp;
        if (Number.isFinite(rxAt) && rxAt > GROUP_ALERT_MIN_VALID_TIME_MS && Date.now() - rxAt > GROUP_ALERT_MAX_AGE_MS) {
          logger.debug?.(`[${account.accountId}] group alert for packet ${admitted.messageId}: stale (stored message)`);
          return;
        }
        const { decision, keywords } = groupAlertGate.decide(admitted.meshChannel, admitted.text);
        if (decision.action !== "write") {
          if (decision.reason !== "no-match") {
            logger.debug?.(`[${account.accountId}] group alert for packet ${admitted.messageId}: ${decision.reason}`);
          }
          return;
        }
        appendGroupAlert(
          {
            ts,
            channel: admitted.target,
            from: admitted.senderId,
            ...(name ? { name } : {}),
            keywords,
            text: admitted.text,
            ...(decision.suppressedBefore > 0 ? { suppressed: decision.suppressedBefore } : {}),
          },
          account.accountId,
        );
        console.log(
          `[${account.accountId}] group alert written for packet ${admitted.messageId} on ${admitted.target} (keywords: ${keywords.length})`,
        );
      } catch (err) {
        console.error(
          `[${account.accountId}] meshtastic group alert write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    // Sender consent (groupLog.respectOkToMqtt, default off): when on, traffic
    // on a public-key channel is logged only when its sender set OK to
    // MQTT, because the agent that reads the log sends it to a model provider.
    const mayLog = (admitted: MeshtasticInboundMessage, packetId: number): boolean => {
      const allowed = mayLogGroupText({
        policy: okToMqttPolicy,
        senderNodeNum: admitted.senderNodeNum,
        channelIsPublic: channelIsPublic(admitted.meshChannel),
        bitfield: packetBitfields.get(`${admitted.senderNodeNum}:${packetId}`),
      });
      if (!allowed) {
        logger.debug?.(
          `[${account.accountId}] group log: skipped packet ${admitted.messageId} on ${admitted.target}, sender did not set OK to MQTT`,
        );
      }
      return allowed;
    };

    const groupDigestHook = (admitted: MeshtasticInboundMessage) => {
      try {
        const packetId = Number(admitted.messageId);
        if (!mayLog(admitted, packetId)) {
          return;
        }
        const text = cleanMeshText(admitted.text);
        if (!text) {
          return;
        }
        const name = cleanMeshText(getNodeLongName(account.accountId, admitted.senderNodeNum) ?? "");
        const ts = new Date().toISOString();
        const written = appendGroupLogEntryOnce(
          {
            ts,
            channel: admitted.target,
            from: admitted.senderId,
            ...(name ? { name } : {}),
            ...(Number.isFinite(packetId) ? { packetId } : {}),
            text,
          },
          account.accountId,
          groupLogLimits,
        );
        if (written) {
          groupAlertHook({ ...admitted, text }, ts, name);
        }
      } catch (err) {
        console.error(
          `[${account.accountId}] meshtastic group digest write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    // Emoji reactions on monitored channels (groupLog.reactions, default off).
    // A log line and nothing else: no alert, no session event, no reply.
    const reactionLogGate = new ReactionLogGate();
    const groupReactionHook = (admitted: MeshtasticInboundMessage) => {
      const reaction = admitted.reaction;
      if (account.config.groupLog?.reactions !== true || !reaction) {
        return;
      }
      try {
        const packetId = Number(admitted.messageId);
        if (!mayLog(admitted, packetId)) {
          return;
        }
        const gate = reactionLogGate.decide();
        if (gate !== "log") {
          if (gate === "first-drop") {
            console.log(
              `[${account.accountId}] group log: more than ${MAX_LOGGED_REACTIONS_PER_HOUR} reactions in an hour, further ones are not logged`,
            );
          }
          return;
        }
        const name = cleanMeshText(getNodeLongName(account.accountId, admitted.senderNodeNum) ?? "");
        appendGroupLogEntryOnce(
          {
            ts: new Date().toISOString(),
            channel: admitted.target,
            from: admitted.senderId,
            ...(name ? { name } : {}),
            ...(Number.isFinite(packetId) ? { packetId } : {}),
            kind: "reaction",
            emoji: cleanMeshText(reaction.emoji),
            ...(reaction.replyId ? { replyTo: reaction.replyId } : {}),
          },
          account.accountId,
          groupLogLimits,
        );
      } catch (err) {
        console.error(
          `[${account.accountId}] meshtastic group digest write failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    const dispatchNormalized = async (
      message: MeshtasticInboundMessage,
      dispatchOpts?: { replayOf?: number; replayReceivedAt?: number },
    ): Promise<void> => {
      if (message.isGroup && !allowedChannels.has(message.meshChannel)) {
        if (dispatchOpts?.replayOf !== undefined) {
          opts.durability?.deadLetter(account.accountId, dispatchOpts.replayOf, "channel-not-monitored");
        } else if (core.logging.shouldLogVerbose()) {
          logger.debug?.(
            `[${account.accountId}] skip mesh channel ${message.meshChannel} (not in allowlist)`,
          );
        }
        return;
      }
      if (dispatchOpts?.replayOf === undefined) {
        // groupPolicy "disabled" ends here, before the message text can reach
        // a log, the activity record or a custom onMessage consumer.
        // handleMeshtasticInbound checks the policy again (replays use it).
        if (message.isGroup && groupsDisabled) {
          runtime.log?.(`meshtastic: drop group sender ${message.senderId} (policy=disabled)`);
          return;
        }
        // console.log, not logger.info: the plugin child logger's info lines
        // never reach gateway.log (verified live; ctx.log and console.* do —
        // meshcore#38 pattern). Inbound mesh messages are airtime evidence
        // and must be auditable. Content redaction
        // (logInboundMessageContent) is unchanged.
        console.log(
          formatInboundLogLine({
            accountId: account.accountId,
            message,
            logMessageContent,
          }),
        );
        core.channel.activity.record({
          channel: "meshtastic",
          accountId: account.accountId,
          direction: "inbound",
          at: message.timestamp,
        });
        // Identity gate (#33, MCP07): same pure function as
        // handleMeshtasticInbound, so no dispatch path — including a custom
        // onMessage consumer — can skip it.
        const gate = evaluateIdentityGate({
          accountId: account.accountId,
          senderNodeNum: message.senderNodeNum,
          isGroup: message.isGroup,
          senderIdentity: message.senderIdentity,
          accountConfig: account.config,
          coreConfig: cfg,
        });
        if (gate.action === "drop") {
          logIdentityGateDrop({
            accountId: account.accountId,
            senderNodeNum: message.senderNodeNum,
            senderId: message.senderId,
            isGroup: message.isGroup,
            decision: gate,
            log: (line) => console.log(line),
          });
          return;
        }
        // Digest mode wins over a custom consumer, as in openclaw-meshcore:
        // channel traffic goes to the group log only.
        if (opts.onMessage && !(message.isGroup && groupMonitorMode === "digest")) {
          await opts.onMessage(message, handle);
          return;
        }
      }
      await handleMeshtasticInbound({
        message,
        account,
        config: cfg,
        runtime,
        myNodeNum: handle.myNodeNum,
        sendReply: dmSendReply,
        statusSink: opts.statusSink,
        durability: opts.durability,
        replayOf: dispatchOpts?.replayOf,
        replayReceivedAt: dispatchOpts?.replayReceivedAt,
        onAdmittedGroup:
          message.isGroup && groupMonitorMode === "digest" ? groupDigestHook : undefined,
        onAdmittedGroupReaction:
          message.isGroup && groupMonitorMode === "digest" ? groupReactionHook : undefined,
      });
    };

    // An owner-approved weak-encryption DM re-enters here, with every gate
    // evaluated again; only the hold is skipped for that one message.
    unsubscribers.push(
      registerWeakDmReleaser(account.accountId, async (message, releaseOpts) => {
        try {
          await handleMeshtasticInbound({
          message,
          account,
          config: cfg,
          runtime,
          myNodeNum: handle.myNodeNum,
          sendReply: dmSendReply,
          statusSink: opts.statusSink,
          durability: opts.durability,
          weakDmApproved: true,
          ownerAcceptedKey: releaseOpts?.ownerAcceptedKey === true,
        });
        } catch (err) {
          console.error(
            `[${account.accountId}] meshtastic: approved DM from ${message.senderId} failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );

    // Tapbacks: mark emoji reactions from the raw packet (the typed text
    // event loses Data.emoji/replyId) so they never start an agent turn.
    // All transports; the raw event fires synchronously before the typed one.
    const tapbackMarks = new TapbackMarks();
    unsubscribers.push(
      handle.device.events.onMeshPacket.subscribe(
        (meshPacket: {
          id: number;
          from: number;
          payloadVariant: { case: string; value: unknown };
        }) => {
          try {
            if (meshPacket.payloadVariant?.case !== "decoded") {
              return;
            }
            const mark = tapbackFromDecoded(meshPacket.payloadVariant.value);
            if (mark) {
              tapbackMarks.mark(meshPacket.from, meshPacket.id, mark);
            }
          } catch {
            // Never let a malformed packet reach the library dispatcher.
          }
        },
      ),
    );

    let encryptedDropCount = 0;
    unsubscribers.push(
      handle.device.events.onMeshPacket.subscribe(
        (meshPacket: {
          id: number;
          from: number;
          to: number;
          channel: number;
          rxTime: number;
          pkiEncrypted?: boolean;
          publicKey?: Uint8Array;
          payloadVariant: { case: string; value: unknown };
        }) => {
          opts.statusSink?.({
            lastEventAt: Date.now(),
            lastTransportActivityAt: Date.now(),
          });
          if (meshPacket.payloadVariant.case === "decoded") {
            // Group log consent: remember the sender's bitfield (OK to MQTT).
            const decodedData = meshPacket.payloadVariant.value as { bitfield?: number } | undefined;
            recordBitfield(meshPacket.from, meshPacket.id, decodedData?.bitfield);
            // Issue #7: record provenance for the typed-event graders. The
            // library strips pki_encrypted/public_key from typed metadata,
            // but this raw event fires synchronously first (verified in
            // @meshtastic/core 2.6.7 handleMeshPacket), so grading at
            // onMessagePacket time is race-free. A PKI packet's key is
            // first-seen-pinned here too (firmware-vouched provenance).
            // Dropped encrypted+pki packets do NOT feed the keybook.
            const pkiEncrypted = meshPacket.pkiEncrypted === true;
            const publicKey = meshtasticKeyBytesToBase64(meshPacket.publicKey) ?? undefined;
            // The radio's copy of a DM the gateway sent carries the
            // RECIPIENT's key (firmware 2.8 hands it over decoded). It says
            // nothing about our own key.
            const observation =
              pkiEncrypted && publicKey && meshPacket.from !== handle.myNodeNum
                ? (observeNodeKey(account.accountId, meshPacket.from, publicKey, "pki-packet") ??
                  undefined)
                : undefined;
            if (observation) {
              // #33: a pin created live for a manually listed node gets the
              // operator mark immediately — waiting for the next restart
              // would strand continuity DMs of a verified contact.
              markIfManualListed(meshPacket.from);
            }
            recordProvenance(meshPacket.from, meshPacket.id, {
              pkiEncrypted,
              publicKey,
              observation,
              xeddsaSigned: readXeddsaSigned(meshPacket),
            });
            return;
          }
          if (meshPacket.payloadVariant.case !== "encrypted") {
            return;
          }
          // #89: the node delivers its own channels and PKI DMs decoded, on
          // every transport (one PhoneAPI). A packet that is still encrypted
          // here belongs to a channel the node does not carry (no channel hash
          // matched), or is a DM the node could not decrypt. The plugin holds
          // no key the node lacks, so it never decrypts: drop it. The first
          // drop per connection goes to gateway.log (console.log; child-logger
          // info lines never reach it), the rest to debug.
          encryptedDropCount += 1;
          const line =
            `[${account.accountId}] dropping encrypted packet ${meshPacket.id} from ${formatMeshtasticNodeId(meshPacket.from)}: ` +
            `the node could not decode it (a channel it does not carry, or a DM it cannot decrypt); ` +
            `the plugin never decrypts mesh traffic itself`;
          if (encryptedDropCount === 1) {
            console.log(`${line} (further drops are logged at debug level)`);
          } else {
            logger.debug?.(line);
          }
        },
      ),
    );

    unsubscribers.push(
      handle.device.events.onMessagePacket.subscribe((packet: MeshtasticPacket) => {
        opts.statusSink?.({
          lastEventAt: Date.now(),
          lastTransportActivityAt: Date.now(),
        });
        const tapback = tapbackMarks.consume(packet.from, packet.id);
        if (tapback && !isReactionEmoji(packet.data ?? "")) {
          // A tapback flag on a payload that is not a short pure emoji is
          // malformed or hostile: no turn, no system event.
          senderIdentityFor(packet.from, packet.id, packet.type === "broadcast");
          logger.info?.(
            `[${account.accountId}] drop malformed tapback from ${formatMeshtasticNodeId(packet.from)} (${packet.type}, payload is not an emoji)`,
          );
          return;
        }
        void (async () => {
          try {
            const message = buildInboundMessage({
              packet,
              myNodeNum: handle.myNodeNum,
              senderIdentity: senderIdentityFor(
                packet.from,
                packet.id,
                packet.type === "broadcast",
              ),
            });
            if (!message) {
              return;
            }
            if (message.isGroup) {
              const channelKey = channelKeys.classOf(message.meshChannel);
              if (channelKey) {
                message.channelKey = channelKey;
              }
            }
            if (tapback) {
              // Reaction note, not a turn: handleMeshtasticInbound runs the
              // same identity gate and access checks, then queues a system
              // event for the session instead of dispatching.
              message.reaction = {
                emoji: message.text,
                ...(tapback.replyId ? { replyId: tapback.replyId } : {}),
              };
            }
            await dispatchNormalized(message);
          } catch (err) {
            const line = `[${account.accountId}] inbound handler failed: ${String(err)}`;
            logger.error?.(line);
            runtime.error?.(line);
          }
        })();
      }),
    );

    // ---- Disconnect detector: reject the outer promise when the device drops ----
    let settled = false;
    // Wired to the settlement promise's reject once it exists (below). A
    // mid-session disconnect must reject that promise — leaving it pending
    // keeps the gateway health-monitor blind and the channel dark
    // indefinitely (meshcore#4 class bug).
    let rejectLifecycle: ((reason: Error) => void) | null = null;
    // minor 3: resolved by doCleanup so a replayed turn stops waiting on a
    // dead socket instead of running to the 5-minute cap.
    let resolveDisconnected: (() => void) | null = null;
    const disconnectedPromise = new Promise<void>((resolve) => {
      resolveDisconnected = resolve;
    });

    const doCleanup = () => {
      if (settled) return;
      settled = true;
      noteLinkState(account.accountId, false);
      resolveDisconnected?.();
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
      // Persist the node book now instead of losing up to one throttle window.
      flushNodeBookWrites();
      void disconnectMeshtasticDevice(account.accountId, handle);
    };
    cleanupOnStartupError = doCleanup;
    noteLinkState(account.accountId, true);

    // Station history, off by default: one line of numbers per hour, local file only.
    unsubscribers.push(
      startStationHistory({
        accountId: account.accountId,
        retentionDays: resolveStationHistoryDays(account.config.stationHistoryDays),
        collect: (nowMs) => collectStationHistory({ accountId: account.accountId }, nowMs),
        log: (line) => console.log(line),
      }),
    );

    // Radio warnings, off by default: compares the numbers above, writes to a local feed file only.
    unsubscribers.push(
      startRadioAlerts({
        accountId: account.accountId,
        enabled: account.config.radioAlerts?.enabled === true,
        historyDays: resolveStationHistoryDays(account.config.stationHistoryDays),
        policy: resolveRadioAlertPolicy(account.config.radioAlerts),
        collect: (nowMs) => collectRadioReadings(account.accountId, account.config.radioAlerts, nowMs),
        log: (line) => console.log(line),
      }),
    );

    let connectReplayDone = false;
    let onConnectReplayDone: (() => void) | null = null;
    unsubscribers.push(
      handle.device.events.onDeviceStatus.subscribe((status: unknown) => {
        const name = statusName(status);
        const now = Date.now();
        if (status === Types.DeviceStatusEnum.DeviceConfigured) {
          connectReplayDone = true;
          const run = onConnectReplayDone;
          onConnectReplayDone = null;
          run?.();
        }
        if (
          status === Types.DeviceStatusEnum.DeviceConnected ||
          status === Types.DeviceStatusEnum.DeviceConfigured ||
          name.includes("DeviceConnected") ||
          name.includes("DeviceConfigured")
        ) {
          opts.statusSink?.({
            connected: true,
            lastConnectedAt: now,
            lastEventAt: now,
            lastTransportActivityAt: now,
          });
        } else if (
          status === Types.DeviceStatusEnum.DeviceDisconnected ||
          name.includes("DeviceDisconnected") ||
          name.toLowerCase().includes("disconnect")
        ) {
          opts.statusSink?.({
            connected: false,
            lastEventAt: now,
            lastTransportActivityAt: now,
          });
          // Device dropped — reject the lifecycle so the health-monitor restarts.
          doCleanup();
          rejectLifecycle?.(
            new Error(`Meshtastic device disconnected (${name})`),
          );
        }
        if (core.logging.shouldLogVerbose()) {
          logger.debug?.(`[${account.accountId}] device status: ${name}`);
        }
      }),
    );

    try {
      // Abortable: a gateway stop or config reload during the connect must
      // not wait for the library's 60 s configure timeout.
      await handle.configure(opts.abortSignal);
    } catch (error) {
      // Release listeners and the node's single API client slot before the
      // lifecycle rejects; the health monitor restarts the account.
      doCleanup();
      throw error;
    }
    if (opts.abortSignal?.aborted) {
      runtime.log?.(`[${account.accountId}] stop requested during connect; releasing the radio`);
      doCleanup();
      return { stop: () => {} };
    }

    // Link watchdog: a connection can stay open while the radio sends nothing
    // (seen once for 32 min, no socket error). Any frame from the radio counts,
    // including the queue-status reply to the library's 30 s heartbeat, which
    // never goes on air. Started only after configure() so it never races the
    // connect phase; stopped by doCleanup() through the unsubscribers list.
    const linkWatchdogMs = resolveLinkWatchdogMs(account.config.linkWatchdogSeconds);
    const linkWatchdog = startLinkWatchdog({
      timeoutMs: linkWatchdogMs,
      onActivity: (at) => {
        opts.statusSink?.({ lastTransportActivityAt: at });
      },
      onSilent: (silentMs) => {
        if (settled || opts.abortSignal?.aborted) {
          return;
        }
        const seconds = Math.round(silentMs / 1_000);
        // Cleanup and the reconnect first: a throwing log or status sink must
        // never leave the dead link in place.
        doCleanup();
        rejectLifecycle?.(new Error(`Meshtastic link silent for ${seconds} s`));
        try {
          console.log(
            `[${account.accountId}] meshtastic: no data from the radio for ${seconds} s although the connection is open; reconnecting (linkWatchdogSeconds ${linkWatchdogMs / 1_000})`,
          );
          opts.statusSink?.({
            connected: false,
            lastError: `link silent for ${seconds} s`,
            lastEventAt: Date.now(),
          });
        } catch {
          // status reporting is best effort
        }
      },
    });
    unsubscribers.push(linkWatchdog.stop);
    const fromRadioEvent = (handle.device.events as unknown as Record<string, unknown>).onFromRadio as
      | { subscribe?: (fn: (frame: unknown) => void) => unknown }
      | undefined;
    const unsubscribeFromRadio = fromRadioEvent?.subscribe?.(() => {
      linkWatchdog.touch();
    });
    if (typeof unsubscribeFromRadio === "function") {
      unsubscribers.push(unsubscribeFromRadio as () => void);
    } else if (fromRadioEvent?.subscribe === undefined && linkWatchdogMs > 0) {
      // Without the frame event nothing would feed the watchdog and a healthy
      // link would reconnect every timeout. Switch it off and say so once.
      linkWatchdog.stop();
      console.log(
        `[${account.accountId}] meshtastic: link watchdog off: the radio library has no frame event to watch`,
      );
    }

    // Operator manual-verification marks (issue #7) and the channel summary
    // need what the radio replays on connect. Pins for nodes first heard later
    // are marked at the next start while listed.
    const afterConnectReplay = () => {
      for (const entry of account.config.pkiManuallyVerified ?? []) {
        // Key-bound entries parse to their node id here; the key comparison
        // itself runs in the identity gate and the startup checks (#33).
        const num = parseManualVerificationEntry(String(entry))?.num;
        if (num === undefined) {
          logger.debug?.(
            `[${account.accountId}] pkiManuallyVerified entry ${JSON.stringify(entry)} is not a node id — ignored`,
          );
          continue;
        }
        if (markNodeKeyManuallyVerified(account.accountId, num)) {
          console.log(
            `[${account.accountId}] pki: key for ${formatMeshtasticNodeId(num)} marked manually verified (operator list)`,
          );
        }
      }
      // #90: one line with the node's channels and their encryption mode
      // (aes-ccm = use_aead, firmware 2.8+). Never the key.
      console.log(
        `[${account.accountId}] meshtastic: node channels: ${formatChannelInfoSummary(listChannelInfo(account.accountId))}`,
      );
    };
    // configure() waits for the end of the replay on TCP and serial, but not
    // over HTTP, where a long station list takes about a minute.
    if (account.transport !== "http" || connectReplayDone) {
      afterConnectReplay();
    } else {
      onConnectReplayDone = afterConnectReplay;
    }

    // Identity gate startup checks (#33): one line per condition, once per
    // start. On TCP and serial that is after the connect replay and the
    // marks above; over HTTP the pins are those of the last run.
    emitStartupLines();

    // console.log, not logger.info — child-logger info lines never reach
    // gateway.log (default 'info' level, no override; ctx.log and console.*
    // lines do). The connect line is the channel's primary liveness
    // evidence. Note: this intentionally logs the endpoint (host:port or
    // serial path) — accepted tradeoff, matching the SDK's own non-redaction
    // of bare host strings.
    console.log(
      `[${account.accountId}] connected to Meshtastic (${account.transport}) at ${formatMeshtasticEndpoint(account)}`,
    );

    // Durability replay (#8): runs AFTER all listeners and the disconnect
    // handler are registered (review M-3), so an abort or socket loss during
    // replay is seen immediately. claimNext counts each attempt at claim;
    // afterId skips rows already tried this pass (review M-1); each event
    // races the remaining deadline so one slow turn cannot stall startup.
    if (opts.durability) {
      const store = opts.durability;
      opts.statusSink?.({
        connected: true,
        lastConnectedAt: Date.now(),
        lastTransportActivityAt: Date.now(),
      });
      const stale = store.sweepStale(account.accountId, durCfg.maxReplayAgeMs);
      if (stale.length > 0) {
        runtime.log?.(
          `[${account.accountId}] durability: ${stale.length} stale pending event(s) dead-lettered (older than maxReplayAgeMs)`,
        );
      }
      const deadline = Date.now() + 5 * 60_000;
      let claimed = 0;
      let lastClaimId = 0;
      let nullStreak = 0;
      for (;;) {
        // M1: stop on abort AND on a dropped socket (settled) — replaying over
        // a dead connection loses replies while marking rows dispatched.
        if (opts.abortSignal?.aborted || settled) {
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          runtime.log?.(
            `[${account.accountId}] durability replay time-capped after ${claimed} event(s); remainder replays next start`,
          );
          break;
        }
        const ev = store.claimNext(
          account.accountId,
          durCfg.maxDispatchAttempts,
          durCfg.leaseMs,
          lastClaimId,
        );
        if (!ev) {
          // nit 2: a guard-truncated pass resumes once before declaring empty.
          nullStreak += 1;
          if (nullStreak >= 2) {
            break;
          }
          continue;
        }
        nullStreak = 0;
        lastClaimId = ev.id;
        claimed += 1;
        let raw: MeshtasticInboundMessage | null = null;
        try {
          const rawJson = store.rawJsonOf(ev.id);
          raw = rawJson ? (JSON.parse(rawJson) as MeshtasticInboundMessage) : null;
        } catch {
          raw = null;
        }
        // minor 4: unparseable rows dead-letter immediately instead of
        // looping boots.
        if (!raw || typeof raw.text !== "string") {
          store.deadLetter(account.accountId, ev.id, raw ? "not-replayable" : "corrupt-raw");
          continue;
        }
        let onAbortOnce: (() => void) | null = null;
        const abortPromise = new Promise((resolve) => {
          if (opts.abortSignal?.aborted || settled) {
            resolve(undefined);
            return;
          }
          onAbortOnce = () => resolve(undefined);
          opts.abortSignal?.addEventListener("abort", onAbortOnce, { once: true });
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            dispatchNormalized(raw, { replayOf: ev.id, replayReceivedAt: ev.receivedAt }),
            abortPromise,
            disconnectedPromise,
            new Promise((resolve) => {
              timer = setTimeout(resolve, remaining);
            }),
          ]);
        } catch (err) {
          store.releaseClaim(
            account.accountId,
            ev.id,
            err instanceof Error ? err.message : String(err),
          );
        } finally {
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          if (onAbortOnce) {
            opts.abortSignal?.removeEventListener("abort", onAbortOnce);
          }
        }
      }
      if (claimed > 0) {
        runtime.log?.(`[${account.accountId}] durability replay: ${claimed} event(s) claimed`);
      }
      if (opts.abortSignal?.aborted) {
        runtime.log?.(`[${account.accountId}] durability replay aborted after ${claimed} event(s)`);
        doCleanup();
        return { stop: () => {} };
      }
    }

    // Return a promise that stays pending while connected. It resolves on
    // external abort and rejects on device disconnect — in both cases the
    // gateway's health-monitor can restart the channel.
    return new Promise<{ stop: () => void }>((resolve, reject) => {
      rejectLifecycle = reject;
      const onAbort = () => {
        if (settled) return;
        // External abort resolves (clean stop) — never route through reject.
        rejectLifecycle = null;
        doCleanup();
        resolve({ stop: () => {} });
      };
      opts.abortSignal?.addEventListener("abort", onAbort, { once: true });

      // M1: an abort that fired before this point (incl. while durability is
      // off) must still settle the monitor.
      if (opts.abortSignal?.aborted && !settled) {
        onAbort();
        return;
      }

      // Poll `settled` — if doCleanup() already ran (device disconnected
      // between configure() and this promise construction) reject immediately.
      if (settled) {
        opts.abortSignal?.removeEventListener("abort", onAbort);
        rejectLifecycle = null;
        reject(new Error("Meshtastic device disconnected during startup"));
      }
    });
  })().catch((error: unknown) => {
    cleanupOnStartupError?.();
    throw error;
  });
}
