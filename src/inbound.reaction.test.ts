import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedMeshtasticAccount } from "./accounts.js";
import { handleMeshtasticInbound } from "./inbound.js";
import type { RuntimeEnv } from "./runtime-api.js";
import { clearMeshtasticRuntime, getMeshtasticRuntime, setMeshtasticRuntime } from "./runtime.js";
import type { CoreConfig, MeshtasticGroupConfig, MeshtasticInboundMessage } from "./types.js";
import { recordSentPacket, resetSentPacketsForTests } from "./tapback.js";

const { enqueueSystemEventMock } = vi.hoisted(() => ({ enqueueSystemEventMock: vi.fn(() => true) }));
vi.mock("openclaw/plugin-sdk/system-event-runtime", () => ({ enqueueSystemEvent: enqueueSystemEventMock }));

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

function installMeshtasticRuntime() {
  setMeshtasticRuntime({
    channel: {
      pairing: {
        readAllowFromStore: readAllowFromStoreMock,
        upsertPairingRequest: upsertPairingRequestMock,
      },
      commands: {
        shouldHandleTextCommands: shouldHandleTextCommandsMock,
      },
      text: {
        hasControlCommand: hasControlCommandMock,
      },
      mentions: {
        buildMentionRegexes: buildMentionRegexesMock,
        matchesMentionPatterns: matchesMentionPatternsMock,
      },
    },
  } as never);
}

function createRuntimeEnv() {
  return {
    log: vi.fn(),
    error: vi.fn(),
  } as unknown as RuntimeEnv;
}

function createAccount(overrides?: Partial<ResolvedMeshtasticAccount>): ResolvedMeshtasticAccount {
  return {
    accountId: "default",
    enabled: true,
    configured: true,
    host: "192.168.1.10",
    port: 4433,
    tls: false,
    config: {
      dmPolicy: "pairing",
      allowFrom: [],
      groupPolicy: "allowlist",
      groupAllowFrom: [],
      channels: [0],
    },
    ...overrides,
  } as ResolvedMeshtasticAccount;
}

function createMessage(overrides?: Partial<MeshtasticInboundMessage>): MeshtasticInboundMessage {
  return {
    messageId: "42",
    target: "!00000002",
    senderNodeNum: 2,
    senderId: "!00000002",
    text: "hello",
    timestamp: Date.now(),
    isGroup: false,
    meshChannel: 0,
    ...overrides,
  };
}


function installDispatchRuntime(inboundRun: ReturnType<typeof vi.fn>) {
  setMeshtasticRuntime({
    channel: {
      pairing: {
        readAllowFromStore: readAllowFromStoreMock,
        upsertPairingRequest: upsertPairingRequestMock,
      },
      commands: {
        shouldHandleTextCommands: shouldHandleTextCommandsMock,
      },
      text: {
        hasControlCommand: hasControlCommandMock,
      },
      mentions: {
        buildMentionRegexes: buildMentionRegexesMock,
        matchesMentionPatterns: matchesMentionPatternsMock,
      },
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          agentId: "meshtastic",
          sessionKey: "meshtastic:channel:0",
          accountId: "default",
        })),
      },
      reply: {
        finalizeInboundContext: vi.fn((ctx) => ctx),
        resolveEnvelopeFormatOptions: vi.fn(() => ({})),
        formatAgentEnvelope: vi.fn(({ body }) => ({
          storePath: "/tmp/sessions.json",
          body,
        })),
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(),
      },
      inbound: {
        buildContext: buildChannelInboundEventContext,
        run: inboundRun,
      },
      session: {
        recordInboundSession: vi.fn(),
        resolveStorePath: vi.fn(() => "/tmp/sessions.json"),
        readSessionUpdatedAt: vi.fn(() => undefined),
      },
    },
    config: {
      current: () => ({ channels: { meshtastic: { host: "192.168.1.10" } } }),
    },
  } as never);
}

describe("meshtastic inbound tapbacks (#95)", () => {
  const ALLOWED = { dmPolicy: "allowlist", allowFrom: ["!00000002"], groupPolicy: "disabled" };
  let inboundRun: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    enqueueSystemEventMock.mockClear().mockReturnValue(true);
    readAllowFromStoreMock.mockReset().mockResolvedValue([]);
    upsertPairingRequestMock.mockReset().mockResolvedValue({ code: "CODE", created: true });
    inboundRun = vi.fn(async () => ({ dispatched: true }));
    installDispatchRuntime(inboundRun);
    resetSentPacketsForTests();
  });

  afterEach(() => {
    clearMeshtasticRuntime();
  });

  function reaction(overrides?: Partial<MeshtasticInboundMessage>): MeshtasticInboundMessage {
    return createMessage({ text: "\u{1F44D}", reaction: { emoji: "\u{1F44D}", replyId: 77 }, ...overrides });
  }

  it("queues an admitted DM reaction as a system event and starts no turn", async () => {
    const sendReply = vi.fn(async () => undefined);
    const runtime = createRuntimeEnv();
    await handleMeshtasticInbound({
      message: reaction(),
      account: createAccount({ config: ALLOWED } as never),
      config: { channels: { meshtastic: { host: "192.168.1.10" } } } as CoreConfig,
      runtime,
      sendReply,
    });
    expect(inboundRun).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
    expect(enqueueSystemEventMock).toHaveBeenCalledTimes(1);
    const [text, opts] = enqueueSystemEventMock.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(text).toBe(
      "Meshtastic reaction: \u{1F44D} from !00000002 on msg 77. A reaction, not a message: no reply is expected.",
    );
    expect(opts.sessionKey).toEqual(expect.any(String));
    expect(opts.contextKey).toBe("meshtastic:reaction:default:2:42");
    expect(opts.replace).toBe(true);
    expect(runtime.log).toHaveBeenCalledWith(
      "meshtastic: reaction from !00000002 on packet 77 queued for the session (no agent turn)",
    );
  });

  it("drops a reaction from an unpaired sender: no pairing challenge, no event", async () => {
    const sendReply = vi.fn(async () => undefined);
    await handleMeshtasticInbound({
      message: reaction(),
      account: createAccount({ config: { pairingIdentity: "any" } } as never),
      config: { channels: { meshtastic: { host: "192.168.1.10" } } } as CoreConfig,
      runtime: createRuntimeEnv(),
      sendReply,
    });
    expect(upsertPairingRequestMock).not.toHaveBeenCalled();
    expect(sendReply).not.toHaveBeenCalled();
    expect(enqueueSystemEventMock).not.toHaveBeenCalled();
    expect(inboundRun).not.toHaveBeenCalled();
  });

  async function runGroup(replyId: number) {
    const { resolveMeshtasticAccount } = await import("./accounts.js");
    const config = {
      channels: {
        meshtastic: {
          host: "192.0.2.10",
          dmPolicy: "pairing",
          groupPolicy: "open",
          channels: [0],
          groups: { "channel:0": { requireMention: false } },
        },
      },
    } as unknown as CoreConfig;
    await handleMeshtasticInbound({
      message: reaction({ isGroup: true, target: "channel:0", reaction: { emoji: "\u2764\uFE0F", replyId } }),
      account: resolveMeshtasticAccount({ cfg: config }),
      config,
      runtime: createRuntimeEnv(),
      sendReply: vi.fn(async () => undefined),
    });
  }

  it("ignores a group reaction on a message the agent did not send", async () => {
    await runGroup(555);
    expect(enqueueSystemEventMock).not.toHaveBeenCalled();
    expect(inboundRun).not.toHaveBeenCalled();
  });

  it("queues a group reaction on the agent's own message", async () => {
    recordSentPacket("default", 555);
    await runGroup(555);
    expect(enqueueSystemEventMock).toHaveBeenCalledTimes(1);
    expect(String(enqueueSystemEventMock.mock.calls[0]![0])).toContain(" in channel:0 on msg 555.");
    expect(inboundRun).not.toHaveBeenCalled();
  });
});
