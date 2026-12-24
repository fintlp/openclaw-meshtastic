import { mkdtempSync } from "node:fs";
import { ChannelKeyTable } from "./channel-key.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOutboundEchoCache } from "./echo-dedupe.js";
import { resetGroupLogStateForTests, setGroupLogPathForTests } from "./group-log.js";
import { monitorMeshtasticProvider } from "./monitor.js";
import type { CoreConfig, MeshtasticInboundMessage } from "./types.js";

const { connectMock, disconnectMock, resolveAccountMock, getRuntimeMock, inboundMock } = vi.hoisted(() => ({
  connectMock: vi.fn(),
  disconnectMock: vi.fn(),
  resolveAccountMock: vi.fn(),
  getRuntimeMock: vi.fn(),
  inboundMock: vi.fn(),
}));
vi.mock("./device-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-client.js")>();
  return { ...actual, connectMeshtasticDevice: connectMock, disconnectMeshtasticDevice: disconnectMock };
});
vi.mock("./accounts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./accounts.js")>();
  return { ...actual, resolveMeshtasticAccount: resolveAccountMock };
});
vi.mock("./runtime.js", () => ({ getMeshtasticRuntime: getRuntimeMock }));
// Stand-in for handleMeshtasticInbound: treat every message as admitted and
// call the digest hook when the monitor passes one (the real admission gate
// is covered in inbound.behavior.test.ts).
vi.mock("./inbound.js", () => ({
  handleMeshtasticInbound: inboundMock,
}));

type Subscriber = (...args: any[]) => void;
function handle() {
  const subs: Record<string, Subscriber[]> = {
    onChannelPacket: [], onMeshPacket: [], onMessagePacket: [], onDeviceStatus: [],
  };
  const subscribeFor = (name: keyof typeof subs) => vi.fn((fn: Subscriber) => {
    subs[name].push(fn);
    return () => {};
  });
  return {
    accountId: "default", myNodeNum: 123,
    configure: vi.fn().mockResolvedValue(undefined),
    device: {
      sendText: vi.fn(async () => 42),
      events: {
        onChannelPacket: { subscribe: subscribeFor("onChannelPacket") },
        onMeshPacket: { subscribe: subscribeFor("onMeshPacket") },
        onMessagePacket: { subscribe: subscribeFor("onMessagePacket") },
        onDeviceStatus: { subscribe: subscribeFor("onDeviceStatus") },
      },
    },
  };
}

function runtime() {
  return {
    config: { current: () => ({ channels: { meshtastic: { host: "192.0.2.10" } } }) },
    logging: {
      getChildLogger: () => ({ info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      shouldLogVerbose: () => false,
    },
    channel: { activity: { record: vi.fn() } },
  };
}

function account(extra: Record<string, unknown> = {}) {
  return {
    accountId: "default", enabled: true, configured: true, transport: "tcp" as const,
    host: "192.0.2.10", port: 4403, tls: false, serialPath: "", baudRate: 115200,
    config: {
      dmPolicy: "pairing", dmIdentity: "off", allowFrom: [],
      groupPolicy: "open", channels: [0], logInboundMessageContent: false,
      ...extra,
    },
  };
}

type ChannelPacket = { index: number; role?: number; psk?: Uint8Array };

const DEFAULT_KEY = new Uint8Array([1]);
const CUSTOM_KEY = new Uint8Array(16).fill(7);
const PRIMARY = 1;
const SECONDARY = 2;

async function runOnce(channels: ChannelPacket[], packet: Record<string, unknown> = {}) {
  const device = handle();
  connectMock.mockResolvedValue(device);
  const abort = new AbortController();
  const monitor = monitorMeshtasticProvider({
    config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
    runtime: { log: vi.fn(), error: vi.fn() } as never,
    abortSignal: abort.signal,
  });
  await vi.waitFor(() => expect(device.configure).toHaveBeenCalled());
  const onChannel = device.device.events.onChannelPacket.subscribe.mock.calls[0]![0] as Subscriber;
  for (const channel of channels) {
    onChannel({ index: channel.index, role: channel.role, settings: { psk: channel.psk } });
  }
  const full = { id: 77, data: "hello mesh", type: "broadcast", rxTime: new Date(), from: 2, to: 0xffffffff, channel: 0, ...packet };
  const onMessage = device.device.events.onMessagePacket.subscribe.mock.calls[0]![0] as Subscriber;
  onMessage(full);
  await vi.waitFor(() => expect(inboundMock).toHaveBeenCalled());
  abort.abort();
  await monitor;
  return (inboundMock.mock.calls[0]![0] as { message: MeshtasticInboundMessage }).message;
}

const publicWarnings = (spy: ReturnType<typeof vi.spyOn>) =>
  spy.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("publicly known key"));

describe("ChannelKeyTable (#83)", () => {
  it("classes default, simpleN and empty keys as public, custom keys as private", () => {
    const table = new ChannelKeyTable();
    table.set(0, PRIMARY, DEFAULT_KEY);
    table.set(1, SECONDARY, new Uint8Array([4]));
    table.set(2, SECONDARY, CUSTOM_KEY);
    table.set(3, SECONDARY, new Uint8Array([0]));
    expect(table.classOf(0)).toBe("public");
    expect(table.classOf(1)).toBe("public");
    expect(table.classOf(2)).toBe("private");
    expect(table.classOf(3)).toBe("public");
    expect(table.classOf(4)).toBeUndefined();
  });

  it("gives a secondary channel with an empty key the primary's class (firmware Channels::getKey)", () => {
    const table = new ChannelKeyTable();
    table.set(1, SECONDARY, new Uint8Array([]));
    expect(table.classOf(1)).toBeUndefined();
    table.set(0, PRIMARY, CUSTOM_KEY);
    expect(table.classOf(1)).toBe("private");
    table.set(0, PRIMARY, DEFAULT_KEY);
    expect(table.classOf(1)).toBe("public");
  });

  it("an empty key on the primary means no encryption", () => {
    const table = new ChannelKeyTable();
    table.set(0, PRIMARY, new Uint8Array([]));
    expect(table.classOf(0)).toBe("public");
  });

  it("drops disabled channels", () => {
    const table = new ChannelKeyTable();
    table.set(2, SECONDARY, CUSTOM_KEY);
    table.set(2, 0, undefined);
    expect(table.classOf(2)).toBeUndefined();
    expect(table.indices()).toEqual([]);
  });
});

describe("Meshtastic public channel visibility (#83)", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    clearOutboundEchoCache();
    resetGroupLogStateForTests();
    setGroupLogPathForTests(join(mkdtempSync(join(tmpdir(), "mt-chkey-")), "log.jsonl"));
    getRuntimeMock.mockReturnValue(runtime());
    inboundMock.mockResolvedValue(undefined);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("marks a group message on the default key as public", async () => {
    resolveAccountMock.mockReturnValue(account());
    const message = await runOnce([{ index: 0, role: PRIMARY, psk: DEFAULT_KEY }]);
    expect(message.channelKey).toBe("public");
  });

  it("marks a group message on a custom key as private", async () => {
    resolveAccountMock.mockReturnValue(account());
    const message = await runOnce([{ index: 0, role: PRIMARY, psk: CUSTOM_KEY }]);
    expect(message.channelKey).toBe("private");
  });

  it("leaves the class out when the node has not reported the channel", async () => {
    resolveAccountMock.mockReturnValue(account());
    const message = await runOnce([]);
    expect(message.channelKey).toBeUndefined();
  });

  it("warns once when groupPolicy open admits a public channel", async () => {
    resolveAccountMock.mockReturnValue(account());
    await runOnce([
      { index: 0, role: PRIMARY, psk: DEFAULT_KEY },
      { index: 0, role: PRIMARY, psk: DEFAULT_KEY },
    ]);
    const lines = publicWarnings(warnSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("channel 0");
  });

  it("does not warn when groupPolicy is disabled", async () => {
    resolveAccountMock.mockReturnValue(account({ groupPolicy: "disabled" }));
    // A direct message, because a disabled channel message never gets this far.
    await runOnce([{ index: 0, role: PRIMARY, psk: DEFAULT_KEY }], { type: "direct", to: 123 });
    expect(publicWarnings(warnSpy)).toEqual([]);
  });

  it("does not warn for a private channel or a channel outside the channels list", async () => {
    resolveAccountMock.mockReturnValue(account({ channels: [0] }));
    await runOnce([
      { index: 0, role: PRIMARY, psk: CUSTOM_KEY },
      { index: 1, role: SECONDARY, psk: DEFAULT_KEY },
    ]);
    expect(publicWarnings(warnSpy)).toEqual([]);
  });

  it("allowlist: warns only for listed public channels", async () => {
    resolveAccountMock.mockReturnValue(
      account({ groupPolicy: "allowlist", channels: [0, 1], groups: { "channel:1": {} } }),
    );
    await runOnce([
      { index: 0, role: PRIMARY, psk: DEFAULT_KEY },
      { index: 1, role: SECONDARY, psk: new Uint8Array([3]) },
    ]);
    const lines = publicWarnings(warnSpy);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("channel 1");
  });

  it("a secondary with an empty key under a private primary is not warned about", async () => {
    resolveAccountMock.mockReturnValue(account({ channels: [0, 1] }));
    await runOnce([
      { index: 0, role: PRIMARY, psk: CUSTOM_KEY },
      { index: 1, role: SECONDARY, psk: new Uint8Array([]) },
    ]);
    expect(publicWarnings(warnSpy)).toEqual([]);
  });
});
