import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMeshtasticInbound } from "./inbound.js";
import { monitorMeshtasticProvider } from "./monitor.js";
import {
  observeNodeKey,
  resetNodeBookForTests,
  setKeyBookPathForTests,
  setNodeBookPathForTests,
} from "./node-book.js";
import { resetIdentityGateThrottleForTests } from "./identity-gate.js";
import {
  formatChannelInfoSummary,
  listChannelInfo,
  recordChannelInfo,
  resetChannelInfoForTests,
} from "./channel-info.js";
import { describeMeshtasticDirectoryGroup } from "./channel.js";
import type { CoreConfig, MeshtasticInboundMessage } from "./types.js";

// #90 monitor wiring: MeshPacket.xeddsa_signed (field 22) read from the raw
// packet's unknown fields grades a broadcast "signed" with key continuity;
// ChannelSettings.use_aead (field 8) feeds the channel info for status and
// the directory. Hand-built packets carry the unknown fields the way
// protobuf-es stores them. Generic fixtures only.

const {
  connectMeshtasticDeviceMock,
  disconnectMeshtasticDeviceMock,
  resolveMeshtasticAccountMock,
  getMeshtasticRuntimeMock,
} = vi.hoisted(() => ({
  connectMeshtasticDeviceMock: vi.fn(),
  disconnectMeshtasticDeviceMock: vi.fn(),
  resolveMeshtasticAccountMock: vi.fn(),
  getMeshtasticRuntimeMock: vi.fn(),
}));

vi.mock("./accounts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./accounts.js")>();
  return { ...actual, resolveMeshtasticAccount: resolveMeshtasticAccountMock };
});
vi.mock("./device-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-client.js")>();
  return {
    ...actual,
    connectMeshtasticDevice: connectMeshtasticDeviceMock,
    disconnectMeshtasticDevice: disconnectMeshtasticDeviceMock,
  };
});
vi.mock("./runtime.js", () => ({ getMeshtasticRuntime: getMeshtasticRuntimeMock }));
vi.mock("./inbound.js", () => ({ handleMeshtasticInbound: vi.fn(async () => undefined) }));

const inboundMock = vi.mocked(handleMeshtasticInbound);

const MY_NUM = 123;
const SENDER = 0x0a0b0c0d;
const KEY_A = Buffer.alloc(32, 0x11).toString("base64");
const KEY_B = Buffer.alloc(32, 0x22).toString("base64");

type Handler = (payload: never) => void;

function createHandle() {
  const subs: Record<string, Handler[]> = {};
  const event = (name: string) => ({
    subscribe: vi.fn((fn: Handler) => {
      (subs[name] ??= []).push(fn);
      return () => {};
    }),
  });
  const handle = {
    accountId: "default",
    myNodeNum: MY_NUM,
    configure: vi.fn(async () => {}),
    device: {
      events: {
        onChannelPacket: event("onChannelPacket"),
        onMeshPacket: event("onMeshPacket"),
        onMessagePacket: event("onMessagePacket"),
        onDeviceStatus: event("onDeviceStatus"),
        onNodeInfoPacket: event("onNodeInfoPacket"),
        onUserPacket: event("onUserPacket"),
        onPositionPacket: event("onPositionPacket"),
        onMyNodeInfo: event("onMyNodeInfo"),
        onDeviceMetadataPacket: event("onDeviceMetadataPacket"),
      },
    },
  };
  return { handle, subs };
}

function fire(subs: Record<string, Handler[]>, name: string, payload: unknown): void {
  for (const fn of subs[name] ?? []) {
    fn(payload as never);
  }
}

/** Raw decoded MeshPacket; `signed` adds field 22 the way protobuf-es keeps unknown fields. */
function rawPacket(overrides: Record<string, unknown>, signed: boolean | "garbage"): Record<string, unknown> {
  const unknown =
    signed === "garbage"
      ? [{ no: 22, wireType: 0, data: new Uint8Array([0x81]) }]
      : signed
        ? [{ no: 22, wireType: 0, data: new Uint8Array([1]) }]
        : undefined;
  return {
    id: 2001,
    from: SENDER,
    to: 0xffffffff,
    channel: 0,
    rxTime: 1790000000,
    pkiEncrypted: false,
    payloadVariant: { case: "decoded", value: {} },
    ...(unknown ? { $unknown: unknown } : {}),
    ...overrides,
  };
}

function typedText(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 2001,
    rxTime: new Date(1790000000 * 1000),
    type: "broadcast",
    from: SENDER,
    to: 0xffffffff,
    channel: 0,
    data: "fixture text",
    ...overrides,
  };
}

let dir: string;

function accountFor(transport: "tcp" | "http" = "tcp") {
  return {
    accountId: "default",
    configured: true,
    transport,
    host: "192.0.2.10",
    port: transport === "tcp" ? 4403 : 4433,
    config: { dmPolicy: "open", allowFrom: ["*"], groupPolicy: "open", channels: [0] },
  };
}

async function startMonitor() {
  const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const { handle, subs } = createHandle();
  connectMeshtasticDeviceMock.mockResolvedValue(handle);
  const abortController = new AbortController();
  const monitorPromise = monitorMeshtasticProvider({
    config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
    runtime: { log: vi.fn(), error: vi.fn() } as never,
    abortSignal: abortController.signal,
  });
  await vi.waitFor(() => expect(handle.configure).toHaveBeenCalled());
  return { consoleLogSpy, subs, abortController, monitorPromise, handle };
}

async function lastInboundMessage(): Promise<MeshtasticInboundMessage> {
  await vi.waitFor(() => expect(inboundMock).toHaveBeenCalled());
  const calls = inboundMock.mock.calls;
  return (calls[calls.length - 1]![0] as { message: MeshtasticInboundMessage }).message;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetNodeBookForTests();
  resetChannelInfoForTests();
  resetIdentityGateThrottleForTests();
  dir = mkdtempSync(join(tmpdir(), "meshtastic-monitor-signed-"));
  setNodeBookPathForTests(join(dir, "meshtastic-nodes.json"));
  setKeyBookPathForTests(join(dir, "meshtastic-keys.json"));
  getMeshtasticRuntimeMock.mockReturnValue({
    config: { current: () => ({ channels: { meshtastic: { host: "192.0.2.10" } } }) },
    logging: {
      getChildLogger: () => ({ info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      shouldLogVerbose: () => false,
    },
    channel: { activity: { record: vi.fn() } },
  });
  resolveMeshtasticAccountMock.mockReturnValue(accountFor("tcp"));
});

afterEach(() => {
  vi.restoreAllMocks();
  resetNodeBookForTests();
  resetChannelInfoForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("monitor: signed broadcasts (#90)", () => {
  it("a signed broadcast from a sender with a pinned key is graded signed and tagged in the log", async () => {
    const { consoleLogSpy, subs, abortController, monitorPromise } = await startMonitor();
    observeNodeKey("default", SENDER, KEY_A, "nodeinfo");
    observeNodeKey("default", SENDER, KEY_A, "nodeinfo");

    fire(subs, "onMeshPacket", rawPacket({}, true));
    fire(subs, "onMessagePacket", typedText({}));

    const message = await lastInboundMessage();
    expect(message.isGroup).toBe(true);
    expect(message.senderIdentity?.grade).toBe("signed");
    expect(message.senderIdentity?.firstContact).toBeUndefined();
    expect(message.senderIdentity?.keySha256).toMatch(/^[0-9a-f]{64}$/);
    expect(message.senderIdentity?.keyFp).toBeUndefined();
    expect(message.text).toBe("fixture text");
    await vi.waitFor(() =>
      expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringMatching(/identity=signed(?!\()/)),
    );
    abortController.abort();
    await monitorPromise;
  });

  it("an unsigned broadcast stays psk-grade", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    observeNodeKey("default", SENDER, KEY_A, "nodeinfo");
    fire(subs, "onMeshPacket", rawPacket({}, false));
    fire(subs, "onMessagePacket", typedText({}));
    expect((await lastInboundMessage()).senderIdentity).toEqual({ grade: "psk-grade" });
    abortController.abort();
    await monitorPromise;
  });

  it("a malformed field 22 is not read as a signature", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    observeNodeKey("default", SENDER, KEY_A, "nodeinfo");
    fire(subs, "onMeshPacket", rawPacket({}, "garbage"));
    fire(subs, "onMessagePacket", typedText({}));
    expect((await lastInboundMessage()).senderIdentity).toEqual({ grade: "psk-grade" });
    abortController.abort();
    await monitorPromise;
  });

  it("a signed broadcast whose node key conflicts with the pin is not shown as signed", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    observeNodeKey("default", SENDER, KEY_A, "nodeinfo");
    observeNodeKey("default", SENDER, KEY_B, "nodeinfo");
    fire(subs, "onMeshPacket", rawPacket({}, true));
    fire(subs, "onMessagePacket", typedText({}));
    const message = await lastInboundMessage();
    expect(message.senderIdentity?.grade).toBe("psk-grade");
    expect(message.senderIdentity?.detail).toContain("signature not shown");
  });

  it("review fix: node DB holds K', a forged NodeInfo with the pinned K arrives over the mesh, then a broadcast signed with K': not signed", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    // Connect replay: keybook pins K, then the node database reports K'.
    fire(subs, "onNodeInfoPacket", { num: SENDER, user: { publicKey: Buffer.alloc(32, 0x11) } });
    fire(subs, "onNodeInfoPacket", { num: SENDER, user: { publicKey: Buffer.alloc(32, 0x22) } });
    // Forged mesh NodeInfo for SENDER carrying the pinned K.
    fire(subs, "onUserPacket", { from: SENDER, data: { publicKey: new Uint8Array(Buffer.alloc(32, 0x11)) } });
    // Broadcast as SENDER, signed with K' (the node verified it with K').
    fire(subs, "onMeshPacket", rawPacket({}, true));
    fire(subs, "onMessagePacket", typedText({}));
    const message = await lastInboundMessage();
    expect(message.senderIdentity?.grade).toBe("psk-grade");
    abortController.abort();
    await monitorPromise;
  });

  it("a signed broadcast from a sender with no known key stays psk-grade", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    fire(subs, "onMeshPacket", rawPacket({}, true));
    fire(subs, "onMessagePacket", typedText({}));
    expect((await lastInboundMessage()).senderIdentity?.grade).toBe("psk-grade");
    abortController.abort();
    await monitorPromise;
  });

  it("a signed DM is not graded signed and gains no rights: known-keys still drops it", async () => {
    const { consoleLogSpy, subs, abortController, monitorPromise } = await startMonitor();
    observeNodeKey("default", SENDER, KEY_A, "nodeinfo");
    fire(subs, "onMeshPacket", rawPacket({ to: MY_NUM }, true));
    fire(subs, "onMessagePacket", typedText({ type: "direct", to: MY_NUM }));
    await vi.waitFor(() =>
      expect(consoleLogSpy).toHaveBeenCalledWith(
        expect.stringContaining("reason=known-key-unverified grade=psk-grade"),
      ),
    );
    expect(inboundMock).not.toHaveBeenCalled();
    abortController.abort();
    await monitorPromise;
  });

  it("over HTTP the raw provenance is not wired: signed broadcasts stay psk-grade", async () => {
    resolveMeshtasticAccountMock.mockReturnValue(accountFor("http"));
    const { subs, abortController, monitorPromise } = await startMonitor();
    observeNodeKey("default", SENDER, KEY_A, "nodeinfo");
    fire(subs, "onMeshPacket", rawPacket({}, true));
    fire(subs, "onMessagePacket", typedText({}));
    expect((await lastInboundMessage()).senderIdentity).toEqual({ grade: "psk-grade" });
    abortController.abort();
    await monitorPromise;
  });
});

describe("monitor: channel AES-CCM flag (#90)", () => {
  it("records use_aead per channel from channel packets and logs one summary line", async () => {
    const { consoleLogSpy, subs, abortController, monitorPromise, handle } = createHandleAndStart();
    await vi.waitFor(() => expect(handle.configure).toHaveBeenCalled());
    abortController.abort();
    await monitorPromise;
    expect(subs).toBeDefined();
    expect(listChannelInfo("default")).toEqual([
      { index: 0, role: "primary", name: "", useAead: false, encryption: "aes-ctr" },
      { index: 1, role: "secondary", name: "Ops", useAead: true, encryption: "aes-ccm" },
    ]);
    expect(consoleLogSpy).toHaveBeenCalledWith(
      expect.stringContaining('node channels: 0 primary "" aes-ctr, 1 secondary "Ops" aes-ccm'),
    );
    // The key itself never reaches the store or the log line.
    expect(JSON.stringify(listChannelInfo("default"))).not.toContain("psk");
  });
});

/** Start the monitor with a configure() that replays two channel packets. */
function createHandleAndStart() {
  const consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const { handle, subs } = createHandle();
  handle.configure = vi.fn(async () => {
    fire(subs, "onChannelPacket", { index: 0, role: 1, settings: { psk: new Uint8Array([1]) } });
    fire(subs, "onChannelPacket", {
      index: 1,
      role: 2,
      settings: {
        psk: new Uint8Array(32).fill(9),
        name: "Ops",
        $unknown: [{ no: 8, wireType: 0, data: new Uint8Array([1]) }],
      },
    });
    fire(subs, "onChannelPacket", { index: 2, role: 0, settings: {} });
  });
  connectMeshtasticDeviceMock.mockResolvedValue(handle);
  const abortController = new AbortController();
  const monitorPromise = monitorMeshtasticProvider({
    config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
    runtime: { log: vi.fn(), error: vi.fn() } as never,
    abortSignal: abortController.signal,
  });
  return { consoleLogSpy, subs, abortController, monitorPromise, handle };
}

describe("channel info store (#90)", () => {
  it("maps roles and encryption, drops disabled channels, ignores malformed input", () => {
    recordChannelInfo("a", { index: 0, role: 1, settings: {} });
    recordChannelInfo("a", { index: 3, role: 2, settings: { psk: new Uint8Array([0]) } });
    recordChannelInfo("a", { index: 4, role: 2, settings: { psk: new Uint8Array(16), useAead: true } });
    recordChannelInfo("a", { index: 9, role: 1, settings: {} });
    recordChannelInfo("a", { index: -1, role: 1 });
    recordChannelInfo("a", null);
    recordChannelInfo("a", "x");
    recordChannelInfo("a", { index: 5, role: 2, settings: { name: "bad\u0007name\nthat-is-long" } });
    expect(listChannelInfo("a").map((c) => [c.index, c.role, c.encryption, c.name])).toEqual([
      [0, "primary", "none", ""],
      [3, "secondary", "none", ""],
      [4, "secondary", "aes-ccm", ""],
      [5, "secondary", "none", "badnamethat-"],
    ]);
    recordChannelInfo("a", { index: 4, role: 0, settings: {} });
    expect(listChannelInfo("a").map((c) => c.index)).toEqual([0, 3, 5]);
    expect(listChannelInfo("other")).toEqual([]);
    expect(formatChannelInfoSummary([])).toBe("none reported");
  });

  it("the directory shows the node's channel name and encryption when known, the id otherwise", () => {
    expect(describeMeshtasticDirectoryGroup("default", "channel:1")).toEqual({ name: "channel:1" });
    recordChannelInfo("default", {
      index: 1,
      role: 2,
      settings: { name: "Ops", psk: new Uint8Array(16).fill(3), $unknown: [{ no: 8, wireType: 0, data: new Uint8Array([1]) }] },
    });
    recordChannelInfo("default", { index: 0, role: 1, settings: { psk: new Uint8Array([1]) } });
    expect(describeMeshtasticDirectoryGroup("default", "channel:1")).toEqual({
      name: "channel:1 (Ops, aes-ccm)",
      raw: { meshChannel: { index: 1, role: "secondary", name: "Ops", encryption: "aes-ccm", useAead: true } },
    });
    expect(describeMeshtasticDirectoryGroup("default", "channel:0").name).toBe("channel:0 (aes-ctr)");
    expect(describeMeshtasticDirectoryGroup("default", "!aabbccdd")).toEqual({ name: "!aabbccdd" });
  });
});
