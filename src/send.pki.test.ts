import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { airtimeUsedMs, clearAirtimeState, resolveAirtimeBudget } from "./airtime.js";
import { resolveAccountAirtime } from "./airtime-limits.js";
import { clearOutboundEchoCache } from "./echo-dedupe.js";
import { meshtasticPacketMs } from "./lora-radio.js";
import {
  meshtasticKeyFingerprint,
  observeNodeKey,
  resetNodeBookForTests,
  setKeyBookPathForTests,
} from "./node-book.js";
import {
  encodePkiDmToRadio,
  generatePkiDmPacketId,
  isFirmwareWithoutPki,
  resolveDmRecipientKey,
} from "./pki-dm.js";
import { clearSendRateLimitState } from "./rate-limit.js";
import { ROUTING_ERROR_NAMES, sendMessageMeshtastic } from "./send.js";
import { decodeToRadioDm, rawSendVia } from "./test-fixtures/raw-dm.js";
import type { CoreConfig } from "./types.js";

// Outbound DMs request PKI and bind the recipient key (issue #91). Fixtures
// use generic node numbers and synthetic 32-byte keys.

const { getMeshtasticDeviceMock } = vi.hoisted(() => ({
  getMeshtasticDeviceMock: vi.fn(),
}));

vi.mock("./device-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-client.js")>();
  return {
    ...actual,
    connectMeshtasticDevice: vi.fn(),
    getMeshtasticDevice: getMeshtasticDeviceMock,
  };
});

const ACCT = "default";
const NODE = 2;
const keyA = new Uint8Array(32).fill(0xa1);
const keyB = new Uint8Array(32).fill(0xb2);
const b64 = (k: Uint8Array) => Buffer.from(k).toString("base64");

function createConfig(overrides?: Record<string, unknown>): CoreConfig {
  return {
    channels: { meshtastic: { host: "192.168.1.10", port: 4403, ...overrides } },
  } as CoreConfig;
}

function fakeHandle(
  sendRawImpl: (bytes: Uint8Array, id?: number) => Promise<number>,
  extra?: { firmwareVersion?: string | null },
) {
  const sendRaw = vi.fn(sendRawImpl);
  const sendText = vi.fn(async () => 1);
  const handle = {
    accountId: ACCT,
    myNodeNum: 123,
    firmwareVersion:
      extra && "firmwareVersion" in extra ? extra.firmwareVersion : "2.7.15.567b8ea",
    device: { sendRaw, sendText },
  };
  getMeshtasticDeviceMock.mockReturnValue(handle);
  return { handle, sendRaw, sendText };
}

let dir: string;

beforeEach(() => {
  resetNodeBookForTests();
  dir = mkdtempSync(join(tmpdir(), "meshtastic-pki-dm-"));
  setKeyBookPathForTests(join(dir, "keys.json"));
});

afterEach(() => {
  resetNodeBookForTests();
  rmSync(dir, { recursive: true, force: true });
  clearOutboundEchoCache();
  clearSendRateLimitState();
  clearAirtimeState();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("PKI DM frame encoding", () => {
  it("decodes with the official ToRadio schema, PKI requested and key bound", () => {
    const bytes = encodePkiDmToRadio({
      id: 123456789,
      to: 0xdeadbeef,
      from: 0x0a0b0c0d,
      payload: new TextEncoder().encode("grüß dich 👋"),
      replyId: 987654321,
      publicKey: keyA,
    });
    const dm = decodeToRadioDm(bytes);
    expect(dm).toMatchObject({
      id: 123456789,
      to: 0xdeadbeef,
      from: 0x0a0b0c0d,
      channel: 0,
      wantAck: true,
      pkiEncrypted: true,
      portnum: 1,
      text: "grüß dich 👋",
      replyId: 987654321,
    });
    expect(Array.from(dm.publicKey)).toEqual(Array.from(keyA));
  });

  it("requests PKI with no key when nothing anchors the recipient", () => {
    const dm = decodeToRadioDm(
      encodePkiDmToRadio({ id: 5, to: NODE, payload: new Uint8Array([0x68, 0x69]), publicKey: null }),
    );
    expect(dm.pkiEncrypted).toBe(true);
    expect(dm.publicKey.length).toBe(0);
    expect(dm.replyId).toBe(0);
    expect(dm.from).toBe(0);
    expect(dm.text).toBe("hi");
  });

  it("refuses a key that is not 32 bytes", () => {
    expect(() =>
      encodePkiDmToRadio({ id: 5, to: NODE, payload: new Uint8Array(1), publicKey: new Uint8Array(31) }),
    ).toThrow(/32 bytes/);
  });

  it("stays under the 512-byte sendRaw cap at the full 221-byte payload", () => {
    const bytes = encodePkiDmToRadio({
      id: 0xffffffff,
      to: 0xfffffffe,
      from: 0xfffffffe,
      payload: new Uint8Array(221).fill(0x41),
      replyId: 0xffffffff,
      publicKey: keyA,
    });
    expect(bytes.length).toBeLessThan(512);
    expect(decodeToRadioDm(bytes).text.length).toBe(221);
  });

  it("generates non-zero packet ids", () => {
    for (let i = 0; i < 50; i += 1) {
      const id = generatePkiDmPacketId();
      expect(id).toBeGreaterThan(0);
      expect(id).toBeLessThan(2 ** 32);
    }
  });
});

describe("firmware PKI support", () => {
  it.each([
    ["2.4.3.efc27f2", true],
    ["v2.4.3", true],
    ["V2.4.0-alpha", true],
    ["v2.8.3.65961e2", false],
    ["2.5.0-rc1", false],
    ["1.3.48", true],
    ["2.5.0.ab7de7f", false],
    ["2.7.15.567b8ea", false],
    ["2.8.3.65961e2", false],
    ["3.0.0", false],
    [null, false],
    ["", false],
    ["garbage", false],
  ])("%s -> without PKI: %s", (version, expected) => {
    expect(isFirmwareWithoutPki(version)).toBe(expected);
  });
});

describe("recipient key resolution", () => {
  it("binds the keybook pin", () => {
    observeNodeKey(ACCT, NODE, b64(keyA), "nodeinfo");
    const key = resolveDmRecipientKey(ACCT, NODE);
    expect(key.source).toBe("pin");
    expect(Array.from(key.publicKey!)).toEqual(Array.from(keyA));
  });

  it("prefers a key-bound pkiManuallyVerified entry over the pin", () => {
    observeNodeKey(ACCT, NODE, b64(keyA), "nodeinfo");
    const key = resolveDmRecipientKey(ACCT, NODE, [`!00000002=${b64(keyB)}`]);
    expect(key.source).toBe("config");
    expect(Array.from(key.publicKey!)).toEqual(Array.from(keyB));
  });

  it("ignores an id-only pkiManuallyVerified entry and uses the pin", () => {
    observeNodeKey(ACCT, NODE, b64(keyA), "nodeinfo");
    expect(resolveDmRecipientKey(ACCT, NODE, ["!00000002"]).source).toBe("pin");
  });

  it("refuses an invalid key-bound entry instead of downgrading", () => {
    expect(() => resolveDmRecipientKey(ACCT, NODE, ["!00000002=not-a-key"])).toThrow(
      /invalid key/,
    );
  });

  it("binds the full key of an eviction tombstone", () => {
    writeFileSync(
      join(dir, "keys.json"),
      JSON.stringify({
        version: 2,
        generatedAt: new Date().toISOString(),
        accountId: ACCT,
        pins: [],
        evicted: [{ num: NODE, key: b64(keyB), keyFp: meshtasticKeyFingerprint(keyB), evictedAt: 1 }],
        repins: [],
      }),
    );
    const key = resolveDmRecipientKey(ACCT, NODE);
    expect(key.source).toBe("tombstone");
    expect(Array.from(key.publicKey!)).toEqual(Array.from(keyB));
  });

  it("returns no key when nothing anchors the node", () => {
    expect(resolveDmRecipientKey(ACCT, NODE)).toEqual({ publicKey: null, source: "none" });
  });
});

describe("sendMessageMeshtastic DM path (issue #91)", () => {
  it("sends every DM part through sendRaw with PKI requested and the pin bound", async () => {
    observeNodeKey(ACCT, NODE, b64(keyA), "nodeinfo");
    const ids: number[] = [];
    const { sendRaw, sendText } = fakeHandle(async (_bytes, id) => {
      ids.push(id!);
      return id!;
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const text = "word ".repeat(60).trim(); // 299 bytes -> 2 parts at the 200-byte default
    const result = await sendMessageMeshtastic("!00000002", text, {
      cfg: createConfig(),
      replyTo: "4242",
    });

    expect(sendText).not.toHaveBeenCalled();
    expect(sendRaw).toHaveBeenCalledTimes(2);
    for (const [index, call] of sendRaw.mock.calls.entries()) {
      const dm = decodeToRadioDm(call[0]);
      expect(dm.pkiEncrypted).toBe(true);
      expect(Array.from(dm.publicKey)).toEqual(Array.from(keyA));
      expect(dm.to).toBe(NODE);
      expect(dm.wantAck).toBe(true);
      expect(dm.replyId).toBe(4242);
      // The queue id passed to sendRaw is the packet id the ACK is matched on.
      expect(dm.id).toBe(call[1]);
      expect(dm.id).toBe(ids[index]);
    }
    expect(result.messageId).toBe(String(ids[1]));
  });

  it("requests PKI without a key when the keybook has no anchor", async () => {
    const sendRaw = rawSendVia(vi.fn(async () => 7));
    getMeshtasticDeviceMock.mockReturnValue({
      accountId: ACCT,
      myNodeNum: 123,
      firmwareVersion: "2.7.15",
      device: { sendRaw, sendText: vi.fn() },
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await sendMessageMeshtastic("!00000002", "hello", { cfg: createConfig() });
    expect(sendRaw.frames).toHaveLength(1);
    expect(sendRaw.frames[0]!.pkiEncrypted).toBe(true);
    expect(sendRaw.frames[0]!.publicKey.length).toBe(0);
  });

  it("binds a key-bound pkiManuallyVerified entry from the account config", async () => {
    observeNodeKey(ACCT, NODE, b64(keyA), "nodeinfo");
    const sendRaw = rawSendVia(vi.fn(async () => 7));
    getMeshtasticDeviceMock.mockReturnValue({
      accountId: ACCT,
      myNodeNum: 123,
      firmwareVersion: "2.7.15",
      device: { sendRaw, sendText: vi.fn() },
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await sendMessageMeshtastic("!00000002", "hello", {
      cfg: createConfig({ pkiManuallyVerified: [`!00000002=${b64(keyB)}`] }),
    });
    expect(Array.from(sendRaw.frames[0]!.publicKey)).toEqual(Array.from(keyB));
  });

  it("fails closed with a clear error and one log line when the radio has no key (PKI_SEND_FAIL_PUBLIC_KEY)", async () => {
    const { sendRaw } = fakeHandle((_bytes, id) => Promise.reject({ id, error: 39 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const error = await sendMessageMeshtastic("!00000002", "secret body", {
      cfg: createConfig(),
    }).catch((e: unknown) => e as Error);

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/DM not sent/);
    expect(error.message).toMatch(/Routing_Error\.PKI_SEND_FAIL_PUBLIC_KEY/);
    expect(error.message).toMatch(/no public key for !00000002/);
    expect(error.message).toMatch(/never sent under the shared channel key/);
    expect(sendRaw).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain("DM to !00000002 refused by the radio");
    expect(line).toContain("no key known to the plugin");
    expect(line).not.toContain("secret body");
    // No success line for a refused send.
    expect(log).not.toHaveBeenCalled();
  });

  it("names the bound key when the radio refuses with PKI_FAILED (key differs)", async () => {
    observeNodeKey(ACCT, NODE, b64(keyA), "nodeinfo");
    fakeHandle((_bytes, id) => Promise.reject({ id, error: 34 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      sendMessageMeshtastic("!00000002", "hello", { cfg: createConfig() }),
    ).rejects.toThrow(/PKI_FAILED.*differs from the bound pin key/);
    const line = String(warn.mock.calls[0]![0]);
    expect(line).toContain(`pin key fp=${meshtasticKeyFingerprint(keyA)}`);
    expect(line).not.toContain(b64(keyA));
  });

  it("refuses DMs before any radio I/O when the gateway firmware predates PKI", async () => {
    const { sendRaw, sendText } = fakeHandle(async () => 1, { firmwareVersion: "2.4.3.efc27f2" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    await expect(
      sendMessageMeshtastic("!00000002", "hello", { cfg: createConfig() }),
    ).rejects.toThrow(/firmware 2\.4\.3\.efc27f2.*needs 2\.5 or newer/);
    expect(sendRaw).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(String(warn.mock.calls[0]![0])).toContain("has no PKI");
  });

  it("refuses for old firmware before charging any send budget", async () => {
    const { handle, sendRaw } = fakeHandle(async (_b, id) => id!, { firmwareVersion: "2.4.3" });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cfg = createConfig({ sendRateLimit: { maxSends: 1 } });
    for (let i = 0; i < 3; i += 1) {
      await expect(sendMessageMeshtastic("!00000002", "hello", { cfg })).rejects.toThrow(
        /needs 2\.5 or newer/,
      );
    }
    expect(sendRaw).not.toHaveBeenCalled();
    // The one-packet account budget is still untouched.
    handle.firmwareVersion = "2.7.15";
    await sendMessageMeshtastic("!00000002", "hello", { cfg });
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing", null],
    ["empty", ""],
    ["unparseable", "custom-build"],
  ])("refuses DMs when the gateway firmware version is %s (fail closed)", async (_label, version) => {
    const { sendRaw, sendText } = fakeHandle(async (_b, id) => id!, { firmwareVersion: version });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      sendMessageMeshtastic("!00000002", "hello", { cfg: createConfig(), firmwareWaitMs: 5 }),
    ).rejects.toThrow(/has not reported a usable firmware version.*never sent under the shared channel key/);
    expect(sendRaw).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(
      warn.mock.calls.filter((c) => String(c[0]).includes("firmware version unknown")),
    ).toHaveLength(1);
  });

  it("refuses an unknown firmware version before charging any send budget", async () => {
    const { handle, sendRaw } = fakeHandle(async (_b, id) => id!, { firmwareVersion: null });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cfg = createConfig({ sendRateLimit: { maxSends: 1, windowMs: 60_000 } });
    for (let i = 0; i < 3; i += 1) {
      await expect(
        sendMessageMeshtastic("!00000002", "hello", { cfg, firmwareWaitMs: 1 }),
      ).rejects.toThrow(/firmware version/);
    }
    expect(sendRaw).not.toHaveBeenCalled();
    handle.firmwareVersion = "2.7.15";
    await sendMessageMeshtastic("!00000002", "hello", { cfg });
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it("waits for a firmware version that arrives after the send starts", async () => {
    const { handle, sendRaw } = fakeHandle(async (_b, id) => id!, { firmwareVersion: null });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const pending = sendMessageMeshtastic("!00000002", "hello", {
      cfg: createConfig(),
      firmwareWaitMs: 2_000,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(sendRaw).not.toHaveBeenCalled();
    // What the device-client metadata handler does on DeviceMetadata.
    const waiters = (handle as { firmwareWaiters?: Set<() => void> }).firmwareWaiters;
    expect(waiters?.size).toBe(1);
    handle.firmwareVersion = "2.7.15.567b8ea";
    for (const resolve of waiters!) resolve();
    await pending;
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it("refuses when a late version shows firmware before 2.5", async () => {
    const { handle, sendRaw } = fakeHandle(async (_b, id) => id!, { firmwareVersion: null });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const pending = sendMessageMeshtastic("!00000002", "hello", {
      cfg: createConfig(),
      firmwareWaitMs: 2_000,
    });
    await new Promise((r) => setTimeout(r, 20));
    handle.firmwareVersion = "2.4.3";
    for (const resolve of (handle as { firmwareWaiters?: Set<() => void> }).firmwareWaiters!) resolve();
    await expect(pending).rejects.toThrow(/firmware 2\.4\.3.*needs 2\.5 or newer/);
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("refuses every part of a multi-part DM when the version is unknown", async () => {
    const { sendRaw } = fakeHandle(async (_b, id) => id!, { firmwareVersion: null });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      sendMessageMeshtastic("!00000002", "x".repeat(600), { cfg: createConfig(), firmwareWaitMs: 1 }),
    ).rejects.toThrow(/firmware version/);
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("returns this DM's own packet id when the ACK wait times out", async () => {
    const { handle, sendRaw } = fakeHandle(() => new Promise<number>(() => undefined), {
      firmwareVersion: "2.7.15",
    });
    // Another packet queued later would be the "newest" id.
    Object.assign(handle.device, { queue: { getState: () => [{ id: 999, added: new Date() }] } });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const result = await sendMessageMeshtastic("!00000002", "hello", {
      cfg: createConfig(),
      ackWaitMs: 1,
    });
    const sentId = sendRaw.mock.calls[0]![1];
    expect(result.messageId).toBe(String(sentId));
    expect(sentId).not.toBe(999);
  });

  it("sends on firmware 2.5 and newer", async () => {
    const { sendRaw } = fakeHandle(async (_b, id) => id!, { firmwareVersion: "2.5.0.ab7de7f" });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await sendMessageMeshtastic("!00000002", "hello", { cfg: createConfig() });
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it("refuses an invalid key-bound entry before charging any budget or touching the radio", async () => {
    const { sendRaw } = fakeHandle(async () => 1);
    await expect(
      sendMessageMeshtastic("!00000002", "hello", {
        cfg: createConfig({ pkiManuallyVerified: ["!00000002=bad"] }),
      }),
    ).rejects.toThrow(/invalid key/);
    expect(sendRaw).not.toHaveBeenCalled();
    expect(getMeshtasticDeviceMock).not.toHaveBeenCalled();
  });

  it("keeps group sends on sendText (no PKI on channels)", async () => {
    const { sendRaw, sendText } = fakeHandle(async () => 1);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await sendMessageMeshtastic("channel:1", "fleet", { cfg: createConfig({ groupTransmit: true }) });
    expect(sendText).toHaveBeenCalledWith("fleet", "broadcast", true, 1, undefined);
    expect(sendRaw).not.toHaveBeenCalled();
  });

  it("keeps the generic refusal text for non-PKI routing errors on DMs", async () => {
    fakeHandle((_bytes, id) => Promise.reject({ id, error: 38 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      sendMessageMeshtastic("!00000002", "hello", { cfg: createConfig() }),
    ).rejects.toThrow(/Routing_Error\.RATE_LIMIT_EXCEEDED/);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("airtime accounting on the PKI DM path", () => {
  it("charges the airtime budget per DM part exactly as computed from the chunks", async () => {
    clearAirtimeState();
    const { sendRaw } = fakeHandle(async (_b, id) => id!);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const cfg = createConfig();
    const text = "word ".repeat(60).trim(); // 2 parts at the 200-byte default
    await sendMessageMeshtastic("!00000002", text, { cfg });
    expect(sendRaw).toHaveBeenCalledTimes(2);

    const { radio } = resolveAccountAirtime(ACCT, undefined);
    const expected = sendRaw.mock.calls
      .map((call) => decodeToRadioDm(call[0]).text)
      .reduce((sum, part) => sum + meshtasticPacketMs(Buffer.byteLength(part, "utf8"), radio), 0);
    expect(airtimeUsedMs(ACCT, resolveAirtimeBudget(undefined))).toBeCloseTo(expected, 0); // the store rounds each charge to 0.1 ms
  });

  it("refuses a DM whole when the airtime budget is spent, before sendRaw", async () => {
    clearAirtimeState();
    const { sendRaw } = fakeHandle(async (_b, id) => id!);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const cfg = createConfig({
      airtimeBudget: { dutyCyclePercent: 0.1, windowMs: 600_000 },
      sendRateLimit: { maxSends: 100 },
    });
    await sendMessageMeshtastic("!00000002", "hi", { cfg });
    await expect(sendMessageMeshtastic("!00000002", "again", { cfg })).rejects.toThrow(
      /airtime budget reached/,
    );
    expect(sendRaw).toHaveBeenCalledTimes(1);
  });

  it("charges no airtime for a DM refused locally for old firmware", async () => {
    clearAirtimeState();
    fakeHandle(async (_b, id) => id!, { firmwareVersion: "2.4.3" });
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(
      sendMessageMeshtastic("!00000002", "hello", { cfg: createConfig() }),
    ).rejects.toThrow(/needs 2\.5 or newer/);
    expect(airtimeUsedMs(ACCT, resolveAirtimeBudget(undefined))).toBe(0);
  });
});

describe("routing error names", () => {
  it("covers every Routing.Error code in meshtastic/protobufs v2.8.3", () => {
    expect(ROUTING_ERROR_NAMES).toEqual({
      0: "NONE",
      1: "NO_ROUTE",
      2: "GOT_NAK",
      3: "TIMEOUT",
      4: "NO_INTERFACE",
      5: "MAX_RETRANSMIT",
      6: "NO_CHANNEL",
      7: "TOO_LARGE",
      8: "NO_RESPONSE",
      9: "DUTY_CYCLE_LIMIT",
      32: "BAD_REQUEST",
      33: "NOT_AUTHORIZED",
      34: "PKI_FAILED",
      35: "PKI_UNKNOWN_PUBKEY",
      36: "ADMIN_BAD_SESSION_KEY",
      37: "ADMIN_PUBLIC_KEY_UNAUTHORIZED",
      38: "RATE_LIMIT_EXCEEDED",
      39: "PKI_SEND_FAIL_PUBLIC_KEY",
    });
  });

  it("agrees with the names the pinned library knows", async () => {
    const { Protobuf } = await import("@meshtastic/core");
    const libraryEnum = (Protobuf as unknown as { Mesh: { Routing_Error: Record<number, string> } })
      .Mesh.Routing_Error;
    for (const [code, name] of Object.entries(ROUTING_ERROR_NAMES)) {
      const libName = libraryEnum[Number(code)];
      if (libName !== undefined) {
        expect(libName).toBe(name);
      }
    }
  });
});
