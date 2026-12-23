import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedMeshtasticAccount } from "./accounts.js";
import { acceptApprovalKey } from "./approval-keys.js";
import { handleMeshtasticInbound } from "./inbound.js";
import type { RuntimeEnv } from "./runtime-api.js";
import { clearMeshtasticRuntime, setMeshtasticRuntime } from "./runtime.js";
import type { CoreConfig, MeshtasticInboundMessage, MeshtasticSenderIdentity } from "./types.js";

// Inbound PKI identity behavior (issue #7 phase 1): the mismatch downgrade
// rides the envelope as structured channel context (never message text), the
// pkiMismatch flag controls admit-vs-drop, and ordinary admission logic is
// unchanged.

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

describe("inbound PKI sender identity (issue #7)", () => {
  beforeEach(() => {
    readAllowFromStoreMock.mockReset().mockResolvedValue([]);
    upsertPairingRequestMock.mockReset().mockResolvedValue({ code: "CODE", created: true });
  });

  afterEach(() => {
    clearMeshtasticRuntime();
  });

  it("legacy mode (dmIdentity=off, pkiMismatch=unverified): a mismatch is admitted unverified and annotated in structured context", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    const identity: MeshtasticSenderIdentity = {
      grade: "mismatch",
      keyFp: "abcdef012345",
      detail: "key changed (pinned fp=001122334455) — admitted unverified",
    };
    await handleMeshtasticInbound({
      message: createMessage(identity),
      account: createAccount({
        config: {
          // 2026.11.1 (MCP07): defaults flipped to drop — this test pins the
          // LEGACY admit path explicitly.
          dmIdentity: "off",
          pkiMismatch: "unverified",
          dmPolicy: "allowlist",
          allowFrom: ["!00000002"],
          groupPolicy: "disabled",
          channels: [0],
        },
      } as ResolvedMeshtasticAccount),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
    expect(inboundRun).toHaveBeenCalled();
    const entries = identityEntries(capture);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      label: "Meshtastic Sender Identity",
      source: "meshtastic",
      payload: { grade: "mismatch", keyFp: "abcdef012345" },
    });
    expect(entries[0].payload.detail).toContain("key changed");
    // Spoof-proof: the annotation never touches the message text.
    expect(capture.ctxPayload?.RawBody).toBe("fixture body");
  });

  it("pkiMismatch=drop refuses a mismatched sender with a distinct log line", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    const runtime = createRuntimeEnv();
    const identity: MeshtasticSenderIdentity = {
      grade: "mismatch",
      keyFp: "abcdef012345",
      detail: "key changed",
    };
    await handleMeshtasticInbound({
      message: createMessage(identity),
      account: createAccount({
        config: {
          dmPolicy: "allowlist",
          allowFrom: ["!00000002"],
          groupPolicy: "disabled",
          channels: [0],
          pkiMismatch: "drop",
        },
      } as ResolvedMeshtasticAccount),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime,
      sendReply: vi.fn(async () => undefined),
    });
    expect(inboundRun).not.toHaveBeenCalled();
    expect(runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("identity gate drop DM !00000002 (reason=pki-mismatch"),
    );
  });

  it("a pki-verified message carries grade and fingerprint in structured context", async () => {
    acceptApprovalKey("default", 2, "ab".repeat(32));
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    await handleMeshtasticInbound({
      message: createMessage({ grade: "pki-verified", keyFp: "001122334455", keySha256: "ab".repeat(32) }),
      account: createAccount(),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
    expect(inboundRun).toHaveBeenCalled();
    expect(identityEntries(capture)[0]?.payload).toEqual({
      grade: "pki-verified",
      keyFp: "001122334455",
    });
  });

  it("a psk-grade message is annotated psk-grade (uniform field, no key data)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    await handleMeshtasticInbound({
      message: createMessage({ grade: "psk-grade" }),
      account: createAccount(),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
    expect(inboundRun).toHaveBeenCalled();
    expect(identityEntries(capture)[0]?.payload).toEqual({ grade: "psk-grade" });
  });

  it("#90: a signed annotation rides structured context as signed on the live path", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    await handleMeshtasticInbound({
      message: createMessage({ grade: "signed", keyFp: "001122334455", keySha256: "ab".repeat(32) }),
      account: createAccount(),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
    expect(inboundRun).toHaveBeenCalled();
    // keySha256 is replay evidence, never shown to the agent.
    expect(identityEntries(capture)[0]?.payload).toEqual({ grade: "signed", keyFp: "001122334455" });
  });

  it("#90: a replayed signed annotation whose key is no longer pinned is shown as psk-grade", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    await handleMeshtasticInbound({
      message: createMessage({ grade: "signed", keyFp: "001122334455", keySha256: "ab".repeat(32) }),
      account: createAccount(),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
      replayOf: 7,
    });
    expect(inboundRun).toHaveBeenCalled();
    const payload = identityEntries(capture)[0]?.payload;
    expect(payload?.grade).toBe("psk-grade");
    expect(payload?.detail).toContain("no longer matches");
  });

  it("a message without identity annotation gets no structured entry (legacy callers)", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    await handleMeshtasticInbound({
      message: createMessage(undefined),
      account: createAccount(),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
    expect(inboundRun).toHaveBeenCalled();
    expect(capture.ctxPayload?.ChannelStructuredContext).toBeUndefined();
  });

  it("ordinary admission logic is unchanged: an unknown mismatched sender still pairs first", async () => {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    const sendReply = vi.fn(async () => undefined);
    await handleMeshtasticInbound({
      message: createMessage({ grade: "mismatch", keyFp: "abcdef012345", detail: "key changed" }),
      account: createAccount({
        config: {
          // 2026.11.1 (MCP07): the gate drops mismatches before pairing by
          // default — this test pins the legacy pairing path explicitly.
          dmIdentity: "off",
          pkiMismatch: "unverified",
          pairingIdentity: "any", // B1: the verified default blocks the challenge
          dmPolicy: "pairing",
          allowFrom: [],
          groupPolicy: "disabled",
          channels: [0],
        },
      } as ResolvedMeshtasticAccount),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply,
    });
    // Pairing challenge, not dispatch — mismatch does not bypass dmPolicy.
    expect(upsertPairingRequestMock).toHaveBeenCalled();
    expect(inboundRun).not.toHaveBeenCalled();
  });
});
describe("inbound channel key context (#83)", () => {
  beforeEach(() => {
    readAllowFromStoreMock.mockReset().mockResolvedValue([]);
  });

  afterEach(() => {
    clearMeshtasticRuntime();
  });

  async function runGroup(channelKey?: "public" | "private") {
    const capture: { ctxPayload?: Record<string, unknown> } = {};
    const inboundRun = installDispatchRuntime(capture);
    await handleMeshtasticInbound({
      message: createMessage(undefined, {
        target: "channel:0",
        isGroup: true,
        ...(channelKey ? { channelKey } : {}),
      }),
      account: createAccount({
        config: {
          dmPolicy: "pairing",
          groupPolicy: "open",
          groupMonitorMode: "session",
          channels: [0],
        },
      } as ResolvedMeshtasticAccount),
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
    expect(inboundRun).toHaveBeenCalled();
    const ctx = (capture.ctxPayload?.ChannelStructuredContext ?? []) as StructuredEntry[];
    return ctx.filter((entry) => entry.type === "mesh_channel_key");
  }

  it("annotates a public channel with a warning detail", async () => {
    const entries = await runGroup("public");
    expect(entries).toHaveLength(1);
    expect(entries[0]!.payload).toMatchObject({ channel: 0, key: "public" });
    expect(String(entries[0]!.payload.detail)).toContain("any sender");
  });

  it("annotates a private channel without a detail", async () => {
    const entries = await runGroup("private");
    expect(entries[0]!.payload).toEqual({ channel: 0, key: "private" });
  });

  it("adds nothing when the class is unknown", async () => {
    expect(await runGroup()).toEqual([]);
  });
});
