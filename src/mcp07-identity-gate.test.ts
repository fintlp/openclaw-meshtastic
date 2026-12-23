import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedMeshtasticAccount } from "./accounts.js";
import { acceptApprovalKey } from "./approval-keys.js";
import { resetPairingReplyBudgetForTests } from "./identity-gate.js";
import { handleMeshtasticInbound } from "./inbound.js";
import type { RuntimeEnv } from "./runtime-api.js";
import { clearMeshtasticRuntime, setMeshtasticRuntime } from "./runtime.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  observeNodeKey,
  resetNodeBookForTests,
  setKeyBookPathForTests,
  setNodeBookPathForTests,
} from "./node-book.js";
import type { CoreConfig, MeshtasticInboundMessage, MeshtasticSenderIdentity } from "./types.js";

// MCP07 regression suite (2026.11.1): forged channel-PSK sender numbers must
// never reach a known-key contact's session, never carry command or owner
// authority, and every refusal happens BEFORE pairing, durability and dispatch.
// Written against the spec in the 2026.11.1 brief. Against v2026.10.35 the
// security cases fail (red); the implementation must turn all of them green.

const {
  buildMentionRegexesMock,
  hasControlCommandMock,
  matchesMentionPatternsMock,
  readAllowFromStoreMock,
  shouldHandleTextCommandsMock,
  upsertPairingRequestMock,
} = vi.hoisted(() => ({
  buildMentionRegexesMock: vi.fn(() => []),
  hasControlCommandMock: vi.fn(() => false),
  matchesMentionPatternsMock: vi.fn(() => false),
  readAllowFromStoreMock: vi.fn(async () => []),
  shouldHandleTextCommandsMock: vi.fn(() => false),
  upsertPairingRequestMock: vi.fn(async () => ({ code: "CODE", created: true })),
}));

vi.mock("./send.js", () => ({
  sendMessageMeshtastic: vi.fn(async () => ({
    messageId: "1",
    target: "!00000002",
    receipt: { kind: "text" },
  })),
}));

function createRuntimeEnv() {
  return { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
}

const DEFAULT_TEST_ACCOUNT_CONFIG = {
  dmPolicy: "allowlist",
  allowFrom: ["!00000002"],
  groupPolicy: "disabled",
  channels: [0],
};

function createAccount(overrides?: Partial<ResolvedMeshtasticAccount>): ResolvedMeshtasticAccount {
  return {
    accountId: "default",
    enabled: true,
    configured: true,
    host: "192.0.2.10",
    port: 4403,
    tls: false,
    config: {
      dmPolicy: "allowlist",
      allowFrom: ["!00000002"],
      groupPolicy: "disabled",
      channels: [0],
    },
    ...overrides,
    // These tests cover admission without the weak-encryption DM hold;
    // weak-dm-hold.test.ts covers the hold.
    config: { weakDmHold: "off", ...(overrides?.config ?? DEFAULT_TEST_ACCOUNT_CONFIG) },
  } as ResolvedMeshtasticAccount;
}

function createMessage(
  senderIdentity?: MeshtasticSenderIdentity,
  overrides?: Partial<MeshtasticInboundMessage>,
): MeshtasticInboundMessage {
  return {
    messageId: "42",
    target: "!00000002",
    senderNodeNum: 2,
    senderId: "!00000002",
    text: "fixture body",
    timestamp: 1790000000000,
    isGroup: false,
    meshChannel: 0,
    ...(senderIdentity ? { senderIdentity } : {}),
    ...overrides,
  };
}

function installDispatchRuntime(capture: { ctxPayload?: Record<string, unknown> }) {
  const inboundRun = vi.fn(async () => ({ dispatched: true }));
  setMeshtasticRuntime({
    channel: {
      pairing: {
        readAllowFromStore: readAllowFromStoreMock,
        upsertPairingRequest: upsertPairingRequestMock,
      },
      commands: { shouldHandleTextCommands: shouldHandleTextCommandsMock },
      text: { hasControlCommand: hasControlCommandMock },
      mentions: {
        buildMentionRegexes: buildMentionRegexesMock,
        matchesMentionPatterns: matchesMentionPatternsMock,
      },
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          agentId: "meshtastic",
          sessionKey: "meshtastic:direct:!00000002",
          accountId: "default",
        })),
      },
      reply: {
        finalizeInboundContext: vi.fn((ctx: Record<string, unknown>) => {
          capture.ctxPayload = ctx;
          return ctx;
        }),
        resolveEnvelopeFormatOptions: vi.fn(() => ({})),
        formatAgentEnvelope: vi.fn(({ body }: { body: string }) => ({
          storePath: "/tmp/sessions.json",
          body,
        })),
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(),
      },
      inbound: {
        buildContext: vi.fn((facts: Parameters<typeof buildChannelInboundEventContext>[0]) => {
          const ctx = buildChannelInboundEventContext(facts) as Record<string, unknown>;
          capture.ctxPayload = ctx;
          return ctx;
        }),
        run: inboundRun,
      },
      session: {
        recordInboundSession: vi.fn(),
        resolveStorePath: vi.fn(() => "/tmp/sessions.json"),
        readSessionUpdatedAt: vi.fn(() => undefined),
      },
    },
    config: {
      current: () => ({ channels: { meshtastic: { host: "192.0.2.10" } } }),
    },
  } as never);
  return inboundRun;
}

type StructuredEntry = {
  label: string;
  source: string;
  type: string;
  payload: Record<string, unknown>;
};

function identityEntries(capture: { ctxPayload?: Record<string, unknown> }): StructuredEntry[] {
  const ctx = (capture.ctxPayload?.ChannelStructuredContext ?? []) as StructuredEntry[];
  return ctx.filter((entry) => entry.type === "mesh_sender_identity");
}


const KEY_A = Buffer.alloc(32, 0x11).toString("base64");
const sha256 = (b64: string) => createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex");
const KEY_B = Buffer.alloc(32, 0x22).toString("base64");
const BASE_CFG = { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig;

function pinWithContinuity(num: number, key = KEY_A) {
  observeNodeKey("default", num, key, "nodeinfo"); // first seen (TOFU)
  observeNodeKey("default", num, key, "pki-packet"); // continuity
}

function account(config: Record<string, unknown>) {
  return createAccount({
    config: { dmPolicy: "allowlist", allowFrom: ["!00000002"], groupPolicy: "disabled", channels: [0], ...config },
  } as ResolvedMeshtasticAccount);
}

async function run(params: {
  identity?: MeshtasticSenderIdentity;
  account?: ResolvedMeshtasticAccount;
  config?: CoreConfig;
  text?: string;
  overrides?: Partial<MeshtasticInboundMessage>;
  replayOf?: number;
  durability?: unknown;
}) {
  const capture: { ctxPayload?: Record<string, unknown> } = {};
  const inboundRun = installDispatchRuntime(capture);
  const runtime = createRuntimeEnv();
  const sendReply = vi.fn(async () => undefined);
  await handleMeshtasticInbound({
    message: createMessage(params.identity, { text: params.text ?? "fixture body", ...params.overrides }),
    account: params.account ?? createAccount(),
    config: params.config ?? BASE_CFG,
    runtime,
    sendReply,
    ...(params.replayOf !== undefined ? { replayOf: params.replayOf } : {}),
    ...(params.durability ? { durability: params.durability as never } : {}),
  });
  const logs = (runtime.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
  return { capture, inboundRun, runtime, sendReply, logs, dispatched: inboundRun.mock.calls.length > 0 };
}

const suppressed = (ctx?: Record<string, unknown>) => ctx?.CommandInterpretationSuppressed === true;

describe("MCP07 identity gate (2026.11.1)", () => {
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "mcp07-"));
    setKeyBookPathForTests(join(dir, "keys.json"));
    setNodeBookPathForTests(join(dir, "nodes.json"));
    readAllowFromStoreMock.mockReset().mockResolvedValue([]);
    upsertPairingRequestMock.mockReset().mockResolvedValue({ code: "CODE", created: true });
    shouldHandleTextCommandsMock.mockReset().mockReturnValue(true);
    hasControlCommandMock.mockReset().mockReturnValue(false);
    matchesMentionPatternsMock.mockReset().mockReturnValue(false);
  });
  afterEach(() => {
    clearMeshtasticRuntime();
    resetNodeBookForTests();
  });

  // --- dmIdentity: "known-keys" (default) ---------------------------------
  it("T1 default: forged psk-grade DM claiming a pinned, allowlisted number is dropped before dispatch", async () => {
    pinWithContinuity(2);
    const r = await run({ identity: { grade: "psk-grade" } });
    expect(r.dispatched).toBe(false);
    expect(r.logs.some((l) => l.includes("identity gate") && l.includes("!00000002"))).toBe(true);
  });

  it("T2 default: forged psk-grade DM claiming a PAIRED (store) number with a pin is dropped", async () => {
    pinWithContinuity(2);
    readAllowFromStoreMock.mockResolvedValue(["!00000002"]);
    const r = await run({ identity: { grade: "psk-grade" }, account: account({ dmPolicy: "pairing", allowFrom: [] }) });
    expect(r.dispatched).toBe(false);
  });

  it("T3 default: forged psk-grade DM for a pinned, NOT yet approved number triggers no pairing challenge and no airtime", async () => {
    pinWithContinuity(2);
    const r = await run({ identity: { grade: "psk-grade" }, account: account({ dmPolicy: "pairing", allowFrom: [] }) });
    expect(upsertPairingRequestMock).not.toHaveBeenCalled();
    expect(r.sendReply).not.toHaveBeenCalled();
    expect(r.dispatched).toBe(false);
  });

  it("T4 default: psk-grade DM from an allowlisted number with NO pin is admitted, commands suppressed", async () => {
    hasControlCommandMock.mockReturnValue(true);
    const r = await run({ identity: { grade: "psk-grade" }, text: "/status" });
    expect(r.dispatched).toBe(true);
    expect(suppressed(r.capture.ctxPayload)).toBe(true);
    expect(r.capture.ctxPayload?.CommandAuthorized).not.toBe(true);
  });

  it("T5 default: pki-verified DM with continuity is admitted with command authority", async () => {
    pinWithContinuity(2);
    acceptApprovalKey("default", 2, sha256(KEY_A));
    hasControlCommandMock.mockReturnValue(true);
    const r = await run({ identity: { grade: "pki-verified", keyFp: "001122334455" }, text: "/status" });
    expect(r.dispatched).toBe(true);
    expect(suppressed(r.capture.ctxPayload)).toBe(false);
    expect(r.capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  it("T6 default: pki-verified FIRST-CONTACT DM under the accepted key is admitted but commands are suppressed", async () => {
    hasControlCommandMock.mockReturnValue(true);
    acceptApprovalKey("default", 2, sha256(KEY_A));
    const r = await run({
      identity: { grade: "pki-verified", keyFp: "001122334455", keySha256: sha256(KEY_A), firstContact: true },
      text: "/status",
    });
    expect(r.dispatched).toBe(true);
    expect(suppressed(r.capture.ctxPayload)).toBe(true);
  });

  it("T7 default: a mismatch is dropped (pkiMismatch now defaults to drop)", async () => {
    const r = await run({ identity: { grade: "mismatch", keyFp: "abcdef012345", detail: "key changed" } });
    expect(r.dispatched).toBe(false);
  });

  it("T8 a message with NO identity annotation is treated as psk-grade (fail closed, not open)", async () => {
    pinWithContinuity(2);
    const r = await run({ identity: undefined });
    expect(r.dispatched).toBe(false);
  });

  // --- dmIdentity: "strict" ------------------------------------------------
  it("T9 strict: psk-grade DM from an unpinned allowlisted number is dropped", async () => {
    const r = await run({ identity: { grade: "psk-grade" }, account: account({ dmIdentity: "strict" }) });
    expect(r.dispatched).toBe(false);
  });

  it("T10 strict: psk-grade sender gets no pairing challenge", async () => {
    const r = await run({ identity: { grade: "psk-grade" }, account: account({ dmIdentity: "strict", dmPolicy: "pairing", allowFrom: [] }) });
    expect(upsertPairingRequestMock).not.toHaveBeenCalled();
    expect(r.sendReply).not.toHaveBeenCalled();
  });

  // --- dmIdentity: "off" (explicit legacy opt-out) -------------------------
  it("T11 off: v35 admission for a pinned number, but commands stay suppressed under commandIdentity=verified", async () => {
    pinWithContinuity(2);
    hasControlCommandMock.mockReturnValue(true);
    const r = await run({ identity: { grade: "psk-grade" }, account: account({ dmIdentity: "off" }), text: "/status" });
    expect(r.dispatched).toBe(true);
    expect(suppressed(r.capture.ctxPayload)).toBe(true);
  });

  // --- owner identity (unconditional) --------------------------------------
  it("T12 owner: an ownerAllowFrom mesh id over psk-grade is dropped even with dmIdentity=off", async () => {
    const cfg = { ...BASE_CFG, commands: { ownerAllowFrom: ["meshtastic:!00000002"] } } as unknown as CoreConfig;
    const r = await run({ identity: { grade: "psk-grade" }, account: account({ dmIdentity: "off" }), config: cfg });
    expect(r.dispatched).toBe(false);
  });

  it("T13 owner: bare (unprefixed) owner entry matches too; first-contact PKI is not enough", async () => {
    const cfg = { ...BASE_CFG, commands: { ownerAllowFrom: ["!00000002"] } } as unknown as CoreConfig;
    const r = await run({ identity: { grade: "pki-verified", keyFp: "001122334455", firstContact: true }, config: cfg });
    expect(r.dispatched).toBe(false);
  });

  it("T14 owner: a group message whose sender is an owner id is dropped (channel traffic cannot prove identity)", async () => {
    const cfg = { ...BASE_CFG, commands: { ownerAllowFrom: ["meshtastic:!00000002"] } } as unknown as CoreConfig;
    const r = await run({
      identity: { grade: "psk-grade" },
      config: cfg,
      account: account({ groupPolicy: "open", groups: { "*": {} } }),
      overrides: { isGroup: true, target: "channel:0" },
    });
    expect(r.dispatched).toBe(false);
  });

  // --- groups ----------------------------------------------------------------
  it("T15 group traffic never carries command authority under commandIdentity=verified", async () => {
    hasControlCommandMock.mockReturnValue(true);
    const r = await run({
      identity: { grade: "psk-grade" },
      text: "/status",
      account: account({ groupPolicy: "open", groups: { "*": {} } }),
      overrides: { isGroup: true, target: "channel:0" },
    });
    expect(r.dispatched).toBe(true);
    expect(suppressed(r.capture.ctxPayload)).toBe(true);
  });

  it("MCP05: an allowlisted group sender cannot bypass requireMention with a suppressed command", async () => {
    hasControlCommandMock.mockReturnValue(true);
    shouldHandleTextCommandsMock.mockReturnValue(true);
    matchesMentionPatternsMock.mockReturnValue(false);
    const r = await run({
      identity: { grade: "psk-grade" },
      text: "/status",
      account: account({
        groupPolicy: "allowlist",
        groupAllowFrom: ["!00000002"],
        groups: { "channel:0": { requireMention: true } },
      }),
      overrides: { isGroup: true, target: "channel:0" },
    });

    expect(r.dispatched).toBe(false);
    expect(r.logs.some((line) => line.includes("missing-mention"))).toBe(true);
    expect(r.capture.ctxPayload).toBeUndefined();
  });

  it("MCP05: a genuinely mentioned command-shaped group message dispatches only as plain text", async () => {
    hasControlCommandMock.mockReturnValue(true);
    shouldHandleTextCommandsMock.mockReturnValue(true);
    matchesMentionPatternsMock.mockReturnValue(true);
    const r = await run({
      identity: { grade: "psk-grade" },
      text: "/status",
      account: account({
        groupPolicy: "allowlist",
        groupAllowFrom: ["!00000002"],
        groups: { "channel:0": { requireMention: true } },
      }),
      overrides: { isGroup: true, target: "channel:0" },
    });

    expect(r.dispatched).toBe(true);
    expect(r.capture.ctxPayload?.RawBody).toBe("/status");
    expect(r.capture.ctxPayload?.CommandAuthorized).toBe(false);
    expect(suppressed(r.capture.ctxPayload)).toBe(true);
  });

  it("MCP05: commandIdentity=policy preserves the explicitly selected legacy command path", async () => {
    hasControlCommandMock.mockReturnValue(true);
    shouldHandleTextCommandsMock.mockReturnValue(true);
    matchesMentionPatternsMock.mockReturnValue(false);
    const r = await run({
      identity: { grade: "psk-grade" },
      text: "/status",
      account: account({
        commandIdentity: "policy",
        groupPolicy: "allowlist",
        groupAllowFrom: ["!00000002"],
        groups: { "channel:0": { requireMention: true } },
      }),
      overrides: { isGroup: true, target: "channel:0" },
    });

    expect(r.dispatched).toBe(true);
    expect(suppressed(r.capture.ctxPayload)).toBe(false);
    expect(r.capture.ctxPayload?.CommandAuthorized).toBe(true);
  });

  // --- manual verification ---------------------------------------------------
  it("T16 pkiManuallyVerified with a configured key: a pki-verified DM under a DIFFERENT key is dropped", async () => {
    pinWithContinuity(2, KEY_B);
    const r = await run({
      identity: { grade: "pki-verified", keyFp: "ffffffffffff" },
      account: account({ pkiManuallyVerified: [`!00000002=${KEY_A}`] }),
    });
    expect(r.dispatched).toBe(false);
  });

  it("T17 pkiManuallyVerified: a psk-grade DM for a listed id is dropped even with dmIdentity=off", async () => {
    const r = await run({ identity: { grade: "psk-grade" }, account: account({ dmIdentity: "off", pkiManuallyVerified: ["!00000002"] }) });
    expect(r.dispatched).toBe(false);
  });

  // --- replay path ------------------------------------------------------------
  it("T18 replay: a stored psk-grade event for a now-pinned number is not dispatched and leaves the queue", async () => {
    pinWithContinuity(2);
    const durability = {
      findDuplicate: vi.fn(() => null),
      intake: vi.fn(() => ({ id: 7, duplicate: false })),
      claim: vi.fn(() => "claimed"),
      releaseClaim: vi.fn(),
      deadLetter: vi.fn(),
      markDispatched: vi.fn(),
      markComplete: vi.fn(),
    };
    const r = await run({ identity: { grade: "psk-grade" }, replayOf: 7, durability });
    expect(r.dispatched).toBe(false);
    expect(durability.deadLetter.mock.calls.length + durability.releaseClaim.mock.calls.length).toBeGreaterThan(0);
  });

  // --- replay revalidation (release review 2026-11-14) ---------------------
  it("T25 a stored pki-verified DM whose authenticating key was retired is dead-lettered, not dispatched", async () => {
    pinWithContinuity(2, KEY_B); // the anchor now holds key B
    const durability = {
      findDuplicate: vi.fn(() => null),
      intake: vi.fn(() => ({ id: 7, duplicate: false })),
      claim: vi.fn(() => "claimed"),
      releaseClaim: vi.fn(),
      deadLetter: vi.fn(),
      markDispatched: vi.fn(),
      markComplete: vi.fn(),
    };
    const r = await run({
      identity: { grade: "pki-verified", keyFp: "001122334455", keySha256: sha256(KEY_A) },
      replayOf: 7,
      durability,
    });
    expect(r.dispatched).toBe(false);
    expect(durability.deadLetter).toHaveBeenCalledWith("default", 7, "identity-gate:stale-key");
  });

  it("T26 a stored pki-verified DM whose key still matches the anchor replays normally", async () => {
    pinWithContinuity(2, KEY_A);
    acceptApprovalKey("default", 2, sha256(KEY_A));
    const durability = {
      findDuplicate: vi.fn(() => null),
      intake: vi.fn(() => ({ id: 7, duplicate: false })),
      claim: vi.fn(() => "claimed"),
      releaseClaim: vi.fn(),
      deadLetter: vi.fn(),
      markDispatched: vi.fn(),
      markComplete: vi.fn(),
    };
    const r = await run({
      identity: { grade: "pki-verified", keyFp: "001122334455", keySha256: sha256(KEY_A) },
      replayOf: 7,
      durability,
    });
    expect(r.dispatched).toBe(true);
    expect(durability.deadLetter).not.toHaveBeenCalled();
  });

  // --- pairing spray guard (B1, review round 3) ---------------------------
  it("B1-T1 a psk-grade pairing spray triggers no challenge, no reply and no dispatch (pairingIdentity=verified default)", async () => {
    resetPairingReplyBudgetForTests();
    const acct = account({ dmPolicy: "pairing", allowFrom: [] });
    for (let i = 0; i < 25; i += 1) {
      const num = 0x00001000 + i;
      const senderId = "!" + num.toString(16).padStart(8, "0");
      const r = await run({
        identity: { grade: "psk-grade" },
        account: acct,
        overrides: { senderNodeNum: num, senderId, target: senderId },
      });
      expect(r.dispatched).toBe(false);
      expect(r.sendReply).not.toHaveBeenCalled();
      expect(r.logs.some((l) => l.includes("pairing-unverified"))).toBe(true);
    }
    expect(upsertPairingRequestMock).not.toHaveBeenCalled();
  });

  it("B1-T2 with pairingIdentity=any a spray gets at most 3 pairing replies per 10 minutes (requests still record)", async () => {
    resetPairingReplyBudgetForTests();
    const acct = account({ dmPolicy: "pairing", allowFrom: [], pairingIdentity: "any" });
    let replies = 0;
    for (let i = 0; i < 25; i += 1) {
      const num = 0x00002000 + i;
      const senderId = "!" + num.toString(16).padStart(8, "0");
      const r = await run({
        identity: { grade: "psk-grade" },
        account: acct,
        overrides: { senderNodeNum: num, senderId, target: senderId },
      });
      replies += r.sendReply.mock.calls.length;
    }
    expect(replies).toBe(3);
    expect(upsertPairingRequestMock.mock.calls.length).toBe(25);
  });

  it("B1-T3 after a spray, a verified contact's turn still runs (the agent budget is untouched)", async () => {
    resetPairingReplyBudgetForTests();
    const acct = account({ dmPolicy: "pairing", allowFrom: ["!00000002"], pairingIdentity: "any" });
    pinWithContinuity(2);
    acceptApprovalKey("default", 2, sha256(KEY_A));
    for (let i = 0; i < 10; i += 1) {
      const num = 0x00003000 + i;
      const senderId = "!" + num.toString(16).padStart(8, "0");
      await run({
        identity: { grade: "psk-grade" },
        account: acct,
        overrides: { senderNodeNum: num, senderId, target: senderId },
      });
    }
    const r = await run({ identity: { grade: "pki-verified", keyFp: "001122334455" }, account: acct });
    expect(r.dispatched).toBe(true);
  });

  it("B1-T4 a pki-verified first-contact DM from a new number gets exactly one pairing reply under the default", async () => {
    resetPairingReplyBudgetForTests();
    const r = await run({
      identity: { grade: "pki-verified", keyFp: "001122334455", firstContact: true },
      account: account({ dmPolicy: "pairing", allowFrom: [] }),
    });
    expect(upsertPairingRequestMock).toHaveBeenCalled();
    expect(r.sendReply).toHaveBeenCalledTimes(1);
    expect(r.dispatched).toBe(false);
  });

  it("B1-T5 a replayed psk-grade event from an unknown sender is dead-lettered without a pairing challenge", async () => {
    resetPairingReplyBudgetForTests();
    const durability = {
      findDuplicate: vi.fn(() => null),
      intake: vi.fn(() => ({ id: 7, duplicate: false })),
      claim: vi.fn(() => "claimed"),
      releaseClaim: vi.fn(),
      deadLetter: vi.fn(),
      markDispatched: vi.fn(),
      markComplete: vi.fn(),
    };
    const r = await run({
      identity: { grade: "psk-grade" },
      account: account({ dmPolicy: "pairing", allowFrom: [] }),
      replayOf: 7,
      durability,
    });
    expect(upsertPairingRequestMock).not.toHaveBeenCalled();
    expect(r.sendReply).not.toHaveBeenCalled();
    expect(r.dispatched).toBe(false);
    // The replay admission path releases the claim (it re-queues and
    // dead-letters at max attempts) — the security property is: no challenge.
    expect(
      durability.deadLetter.mock.calls.length + durability.releaseClaim.mock.calls.length,
    ).toBeGreaterThan(0);
  });
});
