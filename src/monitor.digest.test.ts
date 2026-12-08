import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOutboundEchoCache } from "./echo-dedupe.js";
import {
  readGroupLogEntries,
  resetGroupLogStateForTests,
  setGroupLogPathForTests,
} from "./group-log.js";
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

type RunOpts = {
  /** Sender bitfield for the decoded raw packet; omit to send no raw packet. */
  bitfield?: number | null;
  /** Channel 0 key as sent by the device; omit to send no channel packet. */
  psk?: Uint8Array;
};

async function runOnce(packet: Record<string, unknown>, opts: RunOpts = { bitfield: 1 }) {
  const device = handle();
  connectMock.mockResolvedValue(device);
  const abort = new AbortController();
  const monitor = monitorMeshtasticProvider({
    config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
    runtime: { log: vi.fn(), error: vi.fn() } as never,
    abortSignal: abort.signal,
  });
  await vi.waitFor(() => expect(device.configure).toHaveBeenCalled());
  if (opts.psk) {
    const onChannel = device.device.events.onChannelPacket.subscribe.mock.calls[0]![0] as Subscriber;
    onChannel({ index: 0, settings: { psk: opts.psk } });
  }
  const full = { rxTime: new Date(), from: 2, to: 0xffffffff, channel: 0, ...packet };
  if (opts.bitfield !== undefined) {
    const raw = {
      id: full.id, from: full.from, to: full.to, channel: 0, rxTime: 0,
      payloadVariant: {
        case: "decoded",
        value: opts.bitfield === null ? {} : { bitfield: opts.bitfield },
      },
    };
    // Every onMeshPacket subscriber (the node book hooks it too).
    for (const call of device.device.events.onMeshPacket.subscribe.mock.calls) {
      (call[0] as Subscriber)(raw);
    }
  }
  const onMessage = device.device.events.onMessagePacket.subscribe.mock.calls[0]![0] as Subscriber;
  onMessage(full);
  await vi.waitFor(() => expect(inboundMock).toHaveBeenCalled());
  abort.abort();
  await monitor;
  return inboundMock.mock.calls[0]![0] as {
    message: MeshtasticInboundMessage;
    onAdmittedGroup?: (m: MeshtasticInboundMessage) => void | Promise<void>;
  };
}

describe("Meshtastic digest mode (groupMonitorMode)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOutboundEchoCache();
    resetGroupLogStateForTests();
    setGroupLogPathForTests(join(mkdtempSync(join(tmpdir(), "meshtastic-digest-")), "group-log.jsonl"));
    getRuntimeMock.mockReturnValue(runtime());
    disconnectMock.mockResolvedValue(undefined);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    resetGroupLogStateForTests();
    vi.restoreAllMocks();
  });

  it("defaults to digest: a channel message gets the hook, which writes the group log once", async () => {
    resolveAccountMock.mockReturnValue(account());
    const params = await runOnce({ id: 77, type: "broadcast", data: "hello channel" });
    expect(params.message.isGroup).toBe(true);
    expect(params.onAdmittedGroup).toBeTypeOf("function");
    await params.onAdmittedGroup!(params.message);
    await params.onAdmittedGroup!(params.message);
    const entries = readGroupLogEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual(
      expect.objectContaining({
        channel: "channel:0",
        from: "!00000002",
        packetId: 77,
        text: "hello channel",
      }),
    );
  });

  it("respectOkToMqtt on, OK to MQTT off on the default key: the text is not logged", async () => {
    resolveAccountMock.mockReturnValue(account({ groupLog: { respectOkToMqtt: true } }));
    const params = await runOnce(
      { id: 81, type: "broadcast", data: "please keep me off the internet" },
      { bitfield: 0, psk: new Uint8Array([1]) },
    );
    await params.onAdmittedGroup!(params.message);
    expect(readGroupLogEntries()).toHaveLength(0);
  });

  it("respectOkToMqtt on: no bitfield (firmware before 2.5) counts as not OK", async () => {
    resolveAccountMock.mockReturnValue(account({ groupLog: { respectOkToMqtt: true } }));
    const params = await runOnce({ id: 82, type: "broadcast", data: "old firmware" }, { bitfield: null });
    await params.onAdmittedGroup!(params.message);
    expect(readGroupLogEntries()).toHaveLength(0);
  });

  it("respectOkToMqtt on: a channel with a custom key is logged without the flag", async () => {
    resolveAccountMock.mockReturnValue(account({ groupLog: { respectOkToMqtt: true } }));
    const params = await runOnce(
      { id: 83, type: "broadcast", data: "private channel" },
      { bitfield: 0, psk: new Uint8Array(16).fill(7) },
    );
    await params.onAdmittedGroup!(params.message);
    expect(readGroupLogEntries().map((e) => e.text)).toEqual(["private channel"]);
  });

  it("respectOkToMqtt on: ownNodes are logged without the flag", async () => {
    resolveAccountMock.mockReturnValue(account({ groupLog: { respectOkToMqtt: true, ownNodes: ["!00000002"] } }));
    const params = await runOnce({ id: 84, type: "broadcast", data: "from my T-Deck" }, { bitfield: 0 });
    await params.onAdmittedGroup!(params.message);
    expect(readGroupLogEntries().map((e) => e.text)).toEqual(["from my T-Deck"]);
  });

  it("default (respectOkToMqtt off) logs a default-key text without the flag", async () => {
    resolveAccountMock.mockReturnValue(account());
    const params = await runOnce(
      { id: 85, type: "broadcast", data: "flag ignored" },
      { bitfield: 0, psk: new Uint8Array([1]) },
    );
    await params.onAdmittedGroup!(params.message);
    expect(readGroupLogEntries().map((e) => e.text)).toEqual(["flag ignored"]);
  });

  it("session mode passes no hook, so channel messages route to sessions as before", async () => {
    resolveAccountMock.mockReturnValue(account({ groupMonitorMode: "session" }));
    const params = await runOnce({ id: 78, type: "broadcast", data: "hello channel" });
    expect(params.onAdmittedGroup).toBeUndefined();
  });

  it("DMs never get the hook", async () => {
    resolveAccountMock.mockReturnValue(account());
    const params = await runOnce({ id: 79, type: "direct", to: 123, data: "hello bot" });
    expect(params.message.isGroup).toBe(false);
    expect(params.onAdmittedGroup).toBeUndefined();
  });

  it("a log write failure is logged and contained, never thrown", async () => {
    resolveAccountMock.mockReturnValue(account());
    // A directory where the log file should be: every append fails.
    setGroupLogPathForTests(mkdtempSync(join(tmpdir(), "meshtastic-digest-blocked-")));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const params = await runOnce({ id: 80, type: "broadcast", data: "cannot be written" });
    await expect(Promise.resolve(params.onAdmittedGroup!(params.message))).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledWith(expect.stringContaining("group digest write failed"));
  });
});
