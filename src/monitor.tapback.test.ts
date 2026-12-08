import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleMeshtasticInbound } from "./inbound.js";
import { monitorMeshtasticProvider } from "./monitor.js";
import {
  crc32ForNodeKey,
  flushNodeBookWrites,
  getNodeKeyPin,
  getRepinMarker,
  observeNodeKey,
  resetNodeBookForTests,
  setKeyBookPathForTests,
  setNodeBookPathForTests,
} from "./node-book.js";
import { resetIdentityGateThrottleForTests } from "./identity-gate.js";
import type { CoreConfig, MeshtasticInboundMessage } from "./types.js";

// Monitor-level tapback handling (copied harness from monitor.pki.test.ts).
// Original harness note: monitor-level PKI identity wiring (issue #7 phase 1): raw-packet provenance
// recorded before typed events, keybook pinning from PKI provenance, grading,
// the (from,id) correlation key, the fail-closed encrypted+PKI drop, and the
// operator re-pin action. Generic fixtures only.

const {
  connectMeshtasticDeviceMock,
  disconnectMeshtasticDeviceMock,
  resolveMeshtasticAccountMock,
  getMeshtasticRuntimeMock,
  expandPskMock,
  decryptChannelPacketMock,
} = vi.hoisted(() => ({
  connectMeshtasticDeviceMock: vi.fn(),
  disconnectMeshtasticDeviceMock: vi.fn(),
  resolveMeshtasticAccountMock: vi.fn(),
  getMeshtasticRuntimeMock: vi.fn(),
  expandPskMock: vi.fn(),
  decryptChannelPacketMock: vi.fn(),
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
vi.mock("./crypto.js", () => ({
  expandPsk: expandPskMock,
  decryptChannelPacket: decryptChannelPacketMock,
}));

const inboundMock = vi.mocked(handleMeshtasticInbound);

const MY_NUM = 123;
const SENDER = 456; // !000001c8

function key(marker: number): Uint8Array {
  return new Uint8Array(32).fill(marker);
}

/** A node number that IS crc32-consistent with the given key (2.8+ binding). */
function consistentNum(marker: number): number {
  const num = crc32ForNodeKey(key(marker));
  if (num === 0 || num === 0xffffffff) {
    throw new Error("fixture collision");
  }
  return num;
}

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

function fireRawMeshPacket(
  subs: Record<string, Handler[]>,
  packet: Record<string, unknown>,
): void {
  // The real dispatcher delivers the raw event to every subscriber
  // synchronously (node book first, then the monitor handler).
  for (const fn of subs.onMeshPacket ?? []) {
    fn(packet as never);
  }
}

function decodedPkiPacket(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 1001,
    from: SENDER,
    to: MY_NUM,
    channel: 0,
    rxTime: 1790000000,
    pkiEncrypted: true,
    publicKey: key(0x11),
    payloadVariant: { case: "decoded", value: {} },
    ...overrides,
  };
}

function typedTextPacket(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 1001,
    rxTime: new Date(1790000000 * 1000),
    type: "direct",
    from: SENDER,
    to: MY_NUM,
    channel: 0,
    data: "fixture text",
    ...overrides,
  };
}

let dir: string;
const infoMock = vi.fn();

async function startMonitor(accountConfigExtra?: Record<string, unknown>) {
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
  return { consoleLogSpy, subs, abortController, monitorPromise };
}

async function lastInboundMessage(): Promise<MeshtasticInboundMessage> {
  await vi.waitFor(() => expect(inboundMock).toHaveBeenCalled());
  const calls = inboundMock.mock.calls;
  return (calls[calls.length - 1]![0] as { message: MeshtasticInboundMessage }).message;
}

describe("monitor tapbacks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetNodeBookForTests();
    resetIdentityGateThrottleForTests();
    dir = mkdtempSync(join(tmpdir(), "meshtastic-monitor-tapback-"));
    setNodeBookPathForTests(join(dir, "meshtastic-nodes.json"));
    setKeyBookPathForTests(join(dir, "meshtastic-keys.json"));
    getMeshtasticRuntimeMock.mockReturnValue({
      config: { current: () => ({ channels: { meshtastic: { host: "192.0.2.10" } } }) },
      logging: {
        getChildLogger: () => ({ info: infoMock, error: vi.fn(), debug: vi.fn() }),
        shouldLogVerbose: () => false,
      },
      channel: { activity: { record: vi.fn() } },
    });
    resolveMeshtasticAccountMock.mockReturnValue({
      accountId: "default",
      configured: true,
      transport: "tcp" as const,
      host: "192.0.2.10",
      port: 4403,
      config: { dmPolicy: "pairing", allowFrom: [], groupPolicy: "disabled", channels: [0] },
    });
    expandPskMock.mockReturnValue(new Uint8Array(16).fill(7));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetNodeBookForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  function decodedText(overrides: Record<string, unknown>, data: Record<string, unknown>) {
    return {
      id: 2001,
      from: SENDER,
      to: MY_NUM,
      channel: 0,
      rxTime: 1790000000,
      payloadVariant: { case: "decoded", value: { portnum: 1, payload: new Uint8Array(), ...data } },
      ...overrides,
    };
  }

  function fireTyped(subs: Record<string, Handler[]>, packet: Record<string, unknown>) {
    for (const fn of subs.onMessagePacket ?? []) {
      fn(packet as never);
    }
  }

  it("does not start an agent turn for a DM tapback and logs metadata only", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    fireRawMeshPacket(subs, decodedText({ id: 2001 }, { emoji: 1, replyId: 77 }));
    fireTyped(subs, typedTextPacket({ id: 2001, data: "\u{1F44D}" }));
    // A normal DM right after still reaches the inbound handler.
    fireRawMeshPacket(subs, decodedText({ id: 2002 }, {}));
    fireTyped(subs, typedTextPacket({ id: 2002, data: "hello" }));
    const message = await lastInboundMessage();
    expect(message.text).toBe("hello");
    expect(inboundMock).toHaveBeenCalledTimes(1);
    const lines = infoMock.mock.calls.map((c) => String(c[0]));
    const line = lines.find((l) => l.includes("tapback from"));
    expect(line).toContain("on packet 77");
    expect(line).toContain("no agent turn");
    expect(line).not.toContain("\u{1F44D}");
    abortController.abort();
    await monitorPromise;
  });

  it("drops a group tapback too", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    fireRawMeshPacket(subs, decodedText({ id: 2003, to: 0xffffffff }, { emoji: 1, replyId: 5 }));
    fireTyped(subs, typedTextPacket({ id: 2003, to: 0xffffffff, type: "broadcast", data: "x" }));
    fireRawMeshPacket(subs, decodedText({ id: 2004 }, {}));
    fireTyped(subs, typedTextPacket({ id: 2004, data: "after" }));
    const message = await lastInboundMessage();
    expect(message.text).toBe("after");
    expect(inboundMock).toHaveBeenCalledTimes(1);
    abortController.abort();
    await monitorPromise;
  });

  it("keys the mark by (from, id): another node's packet with the same id is a normal message", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    fireRawMeshPacket(subs, decodedText({ id: 2005, from: SENDER }, { emoji: 1 }));
    fireTyped(subs, typedTextPacket({ id: 2005, from: 789, data: "other node" }));
    const message = await lastInboundMessage();
    expect(message.text).toBe("other node");
    abortController.abort();
    await monitorPromise;
  });

  it("a text with emoji flag 0 is a normal message", async () => {
    const { subs, abortController, monitorPromise } = await startMonitor();
    fireRawMeshPacket(subs, decodedText({ id: 2006 }, { emoji: 0, replyId: 9 }));
    fireTyped(subs, typedTextPacket({ id: 2006, data: "a reply, not a reaction" }));
    const message = await lastInboundMessage();
    expect(message.text).toBe("a reply, not a reaction");
    abortController.abort();
    await monitorPromise;
  });
});
