import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearOutboundEchoCache } from "./echo-dedupe.js";
import { monitorMeshtasticProvider } from "./monitor.js";
import type { CoreConfig, MeshtasticInboundMessage } from "./types.js";

const { enqueueSystemEventMock } = vi.hoisted(() => ({ enqueueSystemEventMock: vi.fn(() => true) }));
vi.mock("openclaw/plugin-sdk/system-event-runtime", () => ({
  enqueueSystemEvent: enqueueSystemEventMock,
  resolveMainSessionKeyFromConfig: () => "agent:main:main",
}));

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
    onChannelPacket: [], onMeshPacket: [], onMessagePacket: [], onDeviceStatus: [], onDetectionSensorPacket: [],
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
        onDetectionSensorPacket: { subscribe: subscribeFor("onDetectionSensorPacket") },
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

async function runSensor(packets: Array<Record<string, unknown>>) {
  const device = handle();
  connectMock.mockResolvedValue(device);
  const abort = new AbortController();
  const monitor = monitorMeshtasticProvider({
    config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
    runtime: { log: vi.fn(), error: vi.fn() } as never,
    abortSignal: abort.signal,
  });
  await vi.waitFor(() => expect(device.configure).toHaveBeenCalled());
  const calls = device.device.events.onDetectionSensorPacket.subscribe.mock.calls;
  for (const packet of packets) {
    for (const call of calls) {
      (call[0] as Subscriber)({ channel: 0, rxTime: new Date(), to: 0xffffffff, type: "broadcast", ...packet });
    }
  }
  abort.abort();
  await monitor;
  return { subscribed: calls.length, sendText: device.device.sendText };
}

describe("Meshtastic sensor alerts in the monitor (#85)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearOutboundEchoCache();
    getRuntimeMock.mockReturnValue(runtime());
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does not subscribe when sensorAlerts is off (default)", async () => {
    resolveAccountMock.mockReturnValue(account());
    expect((await runSensor([{ id: 1, from: 10, data: new TextEncoder().encode("Motion") }])).subscribed).toBe(0);
    expect(enqueueSystemEventMock).not.toHaveBeenCalled();
  });

  it("queues one note in the main session for a listed node, no agent turn", async () => {
    resolveAccountMock.mockReturnValue(account({ sensorAlerts: { enabled: true, allowFrom: ["!0000000a"] } }));
    const run = await runSensor([
      { id: 1, from: 10, data: new TextEncoder().encode("Motion") },
      { id: 2, from: 10, data: new TextEncoder().encode("Motion again") },
      { id: 3, from: 11, data: new TextEncoder().encode("Not listed") },
      { id: 4, from: 123, data: new TextEncoder().encode("Own node") },
    ]);
    expect(enqueueSystemEventMock).toHaveBeenCalledTimes(1);
    const [note, opts] = enqueueSystemEventMock.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(note).toContain("!0000000a on channel 0");
    expect(note).not.toContain("Motion");
    expect(opts).toMatchObject({ sessionKey: "agent:main:main", contextKey: "meshtastic:sensor:default:10", replace: true });
    expect(inboundMock).not.toHaveBeenCalled();
    expect(run.sendText).not.toHaveBeenCalled();
  });
});

