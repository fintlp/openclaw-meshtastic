import {
  buildChannelInboundEventContext,
  runChannelInboundEvent,
} from "openclaw/plugin-sdk/channel-inbound";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedMeshtasticAccount } from "./accounts.js";
import { dmReplayHistorySize, setDmReplayPathForTests } from "./dm-replay.js";
import { openDurabilityStore, type DurabilityStore } from "./durability.js";
import { handleMeshtasticInbound } from "./inbound.js";
import type { RuntimeEnv } from "./runtime-api.js";
import { clearMeshtasticRuntime, setMeshtasticRuntime } from "./runtime.js";
import { clearTurnBudgetState } from "./turn-budget.js";
import type { CoreConfig, MeshtasticInboundMessage } from "./types.js";

// Issue #93: a DM repeated after the 24 h durability dedupe window is dropped
// by the DM replay history, while the durability store's own replays and
// redeliveries still go through.

vi.mock("./send.js", () => ({
  sendMessageMeshtastic: vi.fn(async () => ({
    messageId: "1",
    target: "!00000002",
    receipt: { kind: "text" },
  })),
}));

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

type RunArgs = {
  adapter: {
    resolveTurn: () => unknown;
    onFinalize?: (result: { dispatched: boolean; admission?: { kind?: string } }) => void;
  };
};

function installRuntime(run: (args: RunArgs) => Promise<unknown>) {
  const inboundRun = vi.fn(run);
  setMeshtasticRuntime({
    channel: {
      pairing: {
        readAllowFromStore: vi.fn(async () => []),
        upsertPairingRequest: vi.fn(async () => ({ code: "CODE", created: true })),
      },
      commands: { shouldHandleTextCommands: vi.fn(() => false) },
      text: { hasControlCommand: vi.fn(() => false) },
      mentions: {
        buildMentionRegexes: vi.fn(() => []),
        matchesMentionPatterns: vi.fn(() => false),
      },
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          agentId: "meshtastic",
          sessionKey: "meshtastic:direct:!00000002",
          accountId: "default",
        })),
      },
      reply: {
        finalizeInboundContext: vi.fn((ctx: Record<string, unknown>) => ctx),
        resolveEnvelopeFormatOptions: vi.fn(() => ({})),
        formatAgentEnvelope: vi.fn(({ body }: { body: string }) => ({
          storePath: "/tmp/sessions.json",
          body,
        })),
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(),
      },
      inbound: { buildContext: buildChannelInboundEventContext, run: inboundRun },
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

/** A host that finishes the turn: the durability row is marked dispatched. */
const finishingRun = async (args: RunArgs) => {
  args.adapter.resolveTurn();
  args.adapter.onFinalize?.({ dispatched: true, admission: { kind: "dispatch" } });
  return { dispatched: true };
};

function account(overrides?: Record<string, unknown>): ResolvedMeshtasticAccount {
  return {
    accountId: "default",
    enabled: true,
    configured: true,
    host: "192.0.2.10",
    port: 4403,
    tls: false,
    config: {
      // These DMs carry no PKI grade; turn the weak-DM hold off so the test
      // exercises the replay history, not the hold.
      weakDmHold: "off",
      dmPolicy: "allowlist",
      allowFrom: ["!00000002"],
      groupPolicy: "disabled",
      channels: [0],
      ...overrides,
    },
  } as ResolvedMeshtasticAccount;
}

const config = { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig;

function dm(overrides?: Partial<MeshtasticInboundMessage>): MeshtasticInboundMessage {
  return {
    messageId: "3735928559",
    target: "!00000002",
    senderNodeNum: 2,
    senderId: "!00000002",
    text: "open the garage",
    timestamp: T0,
    isGroup: false,
    meshChannel: 0,
    ...overrides,
  };
}

function runtimeEnv() {
  return { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv & {
    log: ReturnType<typeof vi.fn>;
  };
}

async function deliver(params: {
  message: MeshtasticInboundMessage;
  runtime: RuntimeEnv;
  durability?: DurabilityStore | null;
  replayOf?: number;
  acct?: ResolvedMeshtasticAccount;
}) {
  await handleMeshtasticInbound({
    message: params.message,
    account: params.acct ?? account(),
    config,
    runtime: params.runtime,
    sendReply: vi.fn(async () => undefined),
    durability: params.durability ?? null,
    ...(params.replayOf !== undefined ? { replayOf: params.replayOf, replayReceivedAt: T0 } : {}),
  });
}

function logLines(runtime: { log: ReturnType<typeof vi.fn> }): string[] {
  return runtime.log.mock.calls.map((c) => String(c[0]));
}

describe("DM replay after the dedupe window (#93)", () => {
  let dir: string;
  let store: DurabilityStore | null = null;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
    dir = mkdtempSync(join(tmpdir(), "meshtastic-dm-replay-inbound-"));
    setDmReplayPathForTests(join(dir, "meshtastic-dm-replay.json"));
    store = await openDurabilityStore({ dbPath: join(dir, "d.sqlite") });
  });

  afterEach(() => {
    store?.close();
    store = null;
    clearMeshtasticRuntime();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("drops a DM repeated 25 h later, after the durability window, with a distinct line", async () => {
    const inboundRun = installRuntime(finishingRun);
    const runtime = runtimeEnv();
    await deliver({ message: dm(), runtime, durability: store });
    expect(inboundRun).toHaveBeenCalledTimes(1);

    vi.setSystemTime(T0 + 25 * HOUR);
    // The durability store alone no longer sees this as a duplicate.
    expect(
      store!.findDuplicate("default", "packet:2:3735928559"),
    ).toBeNull();
    await deliver({ message: dm(), runtime, durability: store });

    expect(inboundRun).toHaveBeenCalledTimes(1);
    const lines = logLines(runtime);
    expect(lines.some((l) => l.startsWith("meshtastic: drop DM replay (sender !00000002 packet 3735928559"))).toBe(true);
    expect(lines.some((l) => l.includes("25.0 h ago"))).toBe(true);
    expect(lines.some((l) => l.includes("open the garage"))).toBe(false);
  });

  it("still drops inside 24 h via the durability dedupe (unchanged line)", async () => {
    const inboundRun = installRuntime(finishingRun);
    const runtime = runtimeEnv();
    await deliver({ message: dm(), runtime, durability: store });
    vi.setSystemTime(T0 + HOUR);
    await deliver({ message: dm(), runtime, durability: store });
    expect(inboundRun).toHaveBeenCalledTimes(1);
    expect(logLines(runtime).some((l) => l.includes("drop duplicate inbound"))).toBe(true);
  });

  it("drops a repeat when durability is off", async () => {
    const inboundRun = installRuntime(finishingRun);
    const runtime = runtimeEnv();
    await deliver({ message: dm(), runtime });
    vi.setSystemTime(T0 + 3 * 24 * HOUR);
    await deliver({ message: dm(), runtime });
    expect(inboundRun).toHaveBeenCalledTimes(1);
    expect(logLines(runtime).some((l) => l.includes("drop DM replay") && l.includes("3.0 d ago"))).toBe(
      true,
    );
  });

  it("repeats do not use up the sender's turn budget", async () => {
    clearTurnBudgetState();
    const inboundRun = installRuntime(finishingRun);
    const runtime = runtimeEnv();
    const acct = account({
      inboundTurnBudget: { perSender: 2, perAccount: 2 },
    });
    await deliver({ message: dm(), runtime, acct });
    vi.setSystemTime(T0 + 25 * HOUR);
    for (let i = 0; i < 5; i += 1) {
      await deliver({ message: dm(), runtime, acct });
    }
    expect(inboundRun).toHaveBeenCalledTimes(1);
    // Both turns of this window are still there for the real sender.
    await deliver({ message: dm({ messageId: "101" }), runtime, acct });
    await deliver({ message: dm({ messageId: "102" }), runtime, acct });
    expect(inboundRun).toHaveBeenCalledTimes(3);
    // Over budget: not admitted, so not remembered, and it may come again.
    await deliver({ message: dm({ messageId: "103" }), runtime, acct });
    expect(inboundRun).toHaveBeenCalledTimes(3);
    vi.setSystemTime(T0 + 26 * HOUR);
    await deliver({ message: dm({ messageId: "103" }), runtime, acct });
    expect(inboundRun).toHaveBeenCalledTimes(4);
    clearTurnBudgetState();
  });

  it("admits the same packet id after the 30 day history expires", async () => {
    const inboundRun = installRuntime(finishingRun);
    const runtime = runtimeEnv();
    await deliver({ message: dm(), runtime, durability: store });
    vi.setSystemTime(T0 + 31 * 24 * HOUR);
    await deliver({ message: dm(), runtime, durability: store });
    expect(inboundRun).toHaveBeenCalledTimes(2);
  });

  it("a different packet id from the same sender is not a replay", async () => {
    const inboundRun = installRuntime(finishingRun);
    const runtime = runtimeEnv();
    await deliver({ message: dm(), runtime, durability: store });
    vi.setSystemTime(T0 + 25 * HOUR);
    await deliver({ message: dm({ messageId: "12345" }), runtime, durability: store });
    expect(inboundRun).toHaveBeenCalledTimes(2);
  });

  it("the durability replay of a recorded DM is not dropped", async () => {
    // First live attempt: the host throws, the claim is released, the row
    // stays pending, and (from, id) is already in the replay history.
    const failing = installRuntime(async () => {
      throw new Error("gateway going down");
    });
    const runtime = runtimeEnv();
    await expect(deliver({ message: dm(), runtime, durability: store })).rejects.toThrow(
      "gateway going down",
    );
    expect(failing).toHaveBeenCalledTimes(1);
    expect(dmReplayHistorySize("default")).toBe(1);

    // Restart: the monitor claims the pending row and replays it.
    vi.setSystemTime(T0 + 10 * 60_000);
    const ev = store!.claimNext("default", 3, 60_000);
    expect(ev).not.toBeNull();
    const inboundRun = installRuntime(finishingRun);
    await deliver({
      message: JSON.parse(store!.rawJsonOf(ev!.id)!) as MeshtasticInboundMessage,
      runtime,
      durability: store,
      replayOf: ev!.id,
    });
    expect(inboundRun).toHaveBeenCalledTimes(1);
    expect(logLines(runtime).some((l) => l.includes("drop DM replay"))).toBe(false);
    expect(store!.pendingCount("default")).toBe(0);
  });

  it("a live redelivery of a pending durability row is not dropped", async () => {
    installRuntime(async () => {
      throw new Error("turn failed");
    });
    const runtime = runtimeEnv();
    await expect(deliver({ message: dm(), runtime, durability: store })).rejects.toThrow();

    // The radio hands over the same frame again within 24 h.
    vi.setSystemTime(T0 + HOUR);
    const inboundRun = installRuntime(finishingRun);
    await deliver({ message: dm(), runtime, durability: store });
    expect(inboundRun).toHaveBeenCalledTimes(1);
    expect(logLines(runtime).some((l) => l.includes("drop DM replay"))).toBe(false);
  });

  it("a DM that is not admitted is not recorded", async () => {
    const inboundRun = installRuntime(finishingRun);
    const runtime = runtimeEnv();
    await deliver({
      message: dm(),
      runtime,
      acct: account({ allowFrom: ["!00000009"] }),
    });
    expect(inboundRun).not.toHaveBeenCalled();
    expect(dmReplayHistorySize("default")).toBe(0);

    // Once the sender is allowed, the same packet is a first admission.
    await deliver({ message: dm(), runtime });
    expect(inboundRun).toHaveBeenCalledTimes(1);
  });

  it("channel messages are not recorded and keep the durability window only", async () => {
    const inboundRun = installRuntime(finishingRun);
    const runtime = runtimeEnv();
    const groupAccount = account({
      groupPolicy: "allowlist",
      groupAllowFrom: ["!00000002"],
      groups: { "channel:0": { requireMention: false } },
    });
    const msg = dm({ isGroup: true, target: "channel:0", text: "group turn" });
    await deliver({ message: msg, runtime, durability: store, acct: groupAccount });
    expect(inboundRun).toHaveBeenCalledTimes(1);
    expect(dmReplayHistorySize("default")).toBe(0);

    vi.setSystemTime(T0 + 25 * HOUR);
    await deliver({ message: msg, runtime, durability: store, acct: groupAccount });
    expect(inboundRun).toHaveBeenCalledTimes(2);
  });

  // The mocks above call the hook themselves. This one goes through the host's
  // real turn runner, so a hook in a place the host does not read fails here.
  it("the host's turn runner marks an answered DM dispatched, so a restart does not replay it", async () => {
    // Keep the host's own state out of the developer's real one.
    vi.stubEnv("OPENCLAW_STATE_DIR", dir);
    installRuntime(async (args) =>
      runChannelInboundEvent({
        ...args,
        adapter: {
          ...args.adapter,
          resolveTurn: () => ({
            channel: "meshtastic",
            accountId: "default",
            routeSessionKey: "agent:meshtastic:meshtastic:direct:!00000002",
            storePath: join(dir, "sessions.json"),
            ctxPayload: { SessionKey: "agent:meshtastic:meshtastic:direct:!00000002" },
            recordInboundSession: async () => undefined,
            runDispatch: async () => ({
              queuedFinal: true,
              counts: { tool: 0, block: 0, final: 1 },
            }),
          }),
        },
      } as never),
    );
    await deliver({ message: dm(), runtime: runtimeEnv(), durability: store });
    expect(store!.findDuplicate("default", "packet:2:3735928559")?.state).toBe("dispatched");
    expect(store!.pendingCount("default")).toBe(0);
  });
});
