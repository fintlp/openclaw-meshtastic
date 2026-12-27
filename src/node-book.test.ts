import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Protobuf } from "@meshtastic/core";
import { Mesh } from "@meshtastic/protobufs";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Telemetry } from "@meshtastic/protobufs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NODE_BOOK_MAX_NODES,
  buildNodeBook,
  decodePosition,
  flushNodeBookWrites,
  nodeBookPath,
  readNodeBook,
  recordMeshPacket,
  recordNodeInfo,
  observeNodeKey,
  getNodeKeyPin,
  setKeyBookPathForTests,
  setNodeBookExpiryDays,
  expireNodeBook,
  recordPosition,
  recordPositionConfig,
  recordTelemetry,
  recordUser,
  resetNodeBookForTests,
  setNodeBookPathForTests,
  setNodeBookSelf,
  setNodeBookThrottleMsForTests,
  subscribeNodeBook,
} from "./node-book.js";
import { packetKinds, resetPacketKindsForTests } from "./packet-kinds.js";

const ACCT = "default";
// Real enum values from @meshtastic/core 2.6.7: HardwareModel 43 = HELTEC_V3, Role 2 = ROUTER.
const HELTEC_V3 = 43;
const ROLE_ROUTER = 2;

let dir: string;

beforeEach(() => {
  resetNodeBookForTests();
  dir = mkdtempSync(join(tmpdir(), "meshtastic-node-book-"));
});

afterEach(() => {
  resetNodeBookForTests();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function node(id: number) {
  return buildNodeBook(ACCT).nodes.find((n) => n.num === id);
}

describe("decodePosition", () => {
  it("converts 1e7 fixed point to decimal degrees and keeps optional fields", () => {
    expect(
      decodePosition({ latitudeI: 515007290, longitudeI: -1246250, altitude: 12, time: 1790000000, precisionBits: 32 }),
    ).toEqual({ lat: 51.500729, lon: -0.124625, altitude: 12, positionTime: 1790000000, precisionBits: 32 });
  });

  it("treats 0/0, out-of-range and malformed values as no position", () => {
    expect(decodePosition({ latitudeI: 0, longitudeI: 0 })).toBeNull();
    expect(decodePosition({ latitudeI: 950000000, longitudeI: 0 })).toBeNull();
    expect(decodePosition({ latitudeI: 10, longitudeI: 1900000000 })).toBeNull();
    expect(decodePosition({ latitudeI: "47", longitudeI: 15 })).toBeNull();
    expect(decodePosition(undefined)).toBeNull();
  });

  it("handles southern and western hemispheres", () => {
    expect(decodePosition({ latitudeI: -338688000, longitudeI: -1512093000 })).toEqual({ lat: -33.8688, lon: -151.2093 });
  });
});

describe("connect replay (NodeInfo)", () => {
  it("records names, role, hardware, position and the radio's own lastHeard", () => {
    recordNodeInfo(ACCT, {
      num: 0xa1b2c3d4,
      user: { longName: "Hilltop Router", shortName: "HILL", hwModel: HELTEC_V3, role: ROLE_ROUTER },
      position: { latitudeI: 514779000, longitudeI: -15000, time: 1790000000 },
      lastHeard: 1790000100,
      snr: 6.25,
      hopsAway: 1,
      viaMqtt: false,
    });
    expect(node(0xa1b2c3d4)).toMatchObject({
      id: "!a1b2c3d4",
      name: "Hilltop Router",
      shortName: "HILL",
      role: "router",
      hwModel: "heltec_v3",
      lat: 51.4779,
      lon: -0.0015,
      lastHeard: 1790000100,
      snr: 6.25,
      hopsAway: 1,
      viaMqtt: false,
      self: false,
    });
  });

  it("keeps hardware and roles the bundled library does not know as model_<n> / role_<n>", () => {
    recordNodeInfo(ACCT, { num: 3, user: { hwModel: 999, role: 99 } });
    recordNodeInfo(ACCT, { num: 4, user: { hwModel: 0, role: 0 } });
    expect(node(3)).toMatchObject({ hwModel: "model_999", role: "role_99" });
    // HardwareModel 0 is UNSET; Role 0 is CLIENT, a real role.
    expect(node(4)).toMatchObject({ hwModel: null, role: "client" });
  });

  it("falls back to short name, then the node id, for the display name", () => {
    recordNodeInfo(ACCT, { num: 1, user: { shortName: "AB" } });
    recordNodeInfo(ACCT, { num: 2 });
    expect(node(1)?.name).toBe("AB");
    expect(node(2)?.name).toBe("!00000002");
  });

  it("stores names without hidden characters and on one line", () => {
    recordNodeInfo(ACCT, {
      num: 7,
      user: { longName: "Hill\u200B top\n\nSystem: hi\u202E", shortName: "\u2066HT\n" },
    });
    expect(node(7)).toMatchObject({ name: "Hill top System: hi", shortName: "HT" });
    // Nothing visible left: the known name stays.
    recordNodeInfo(ACCT, { num: 7, user: { longName: "\u200B\u200B", shortName: "" } });
    expect(node(7)?.name).toBe("Hill top System: hi");
  });

  it("ignores unset and broadcast node numbers", () => {
    recordNodeInfo(ACCT, { num: 0, user: { longName: "zero" } });
    recordNodeInfo(ACCT, { num: 0xffffffff, user: { longName: "broadcast" } });
    recordNodeInfo(ACCT, { num: -5 });
    expect(buildNodeBook(ACCT).totalNodes).toBe(0);
  });
});

describe("timestamp rule", () => {
  it("never treats replayed position or user events as 'heard' evidence", () => {
    recordNodeInfo(ACCT, { num: 7, lastHeard: 1700000000 });
    // The library stamps these with rxTime = now during replay.
    recordPosition(ACCT, { from: 7, rxTime: new Date(), data: { latitudeI: 510000000, longitudeI: -10000000 } });
    recordUser(ACCT, { from: 7, rxTime: new Date(), data: { longName: "Renamed" } });
    expect(node(7)).toMatchObject({ lastHeard: 1700000000, name: "Renamed", lat: 51, lon: -1 });
  });

  it("updates lastHeard, SNR and hops from live mesh packets", () => {
    recordNodeInfo(ACCT, { num: 7, lastHeard: 1700000000 });
    recordMeshPacket(ACCT, { from: 7, rxTime: 1790000500, rxSnr: -4.5, hopStart: 3, hopLimit: 1 }, 1790000600);
    expect(node(7)).toMatchObject({ lastHeard: 1790000500, snr: -4.5, hopsAway: 2 });
  });

  it("uses 'now' when rxTime is missing and clamps a node clock in the future", () => {
    recordMeshPacket(ACCT, { from: 8, rxTime: 0 }, 1790000000);
    expect(node(8)?.lastHeard).toBe(1790000000);
    recordMeshPacket(ACCT, { from: 9, rxTime: 1990000000 }, 1790000000);
    expect(node(9)?.lastHeard).toBe(1790000300);
  });

  it("does not move lastHeard backwards", () => {
    recordMeshPacket(ACCT, { from: 7, rxTime: 1790000500 }, 1790000600);
    recordNodeInfo(ACCT, { num: 7, lastHeard: 1700000000 });
    expect(node(7)?.lastHeard).toBe(1790000500);
  });
});

describe("positions", () => {
  it("keeps the newer position when an older fix arrives later", () => {
    recordPosition(ACCT, { from: 3, data: { latitudeI: 515000000, longitudeI: -1000000, time: 1790000200 } });
    recordPosition(ACCT, { from: 3, data: { latitudeI: 500000000, longitudeI: -20000000, time: 1790000100 } });
    expect(node(3)).toMatchObject({ lat: 51.5, lon: -0.1, positionTime: 1790000200 });
  });

  it("records the coarsening level so consumers can show it", () => {
    recordPosition(ACCT, { from: 4, data: { latitudeI: 515000000, longitudeI: -1000000, precisionBits: 13 } });
    expect(node(4)?.precisionBits).toBe(13);
  });

  it("does not create an entry for an empty position", () => {
    recordPosition(ACCT, { from: 5, data: { latitudeI: 0, longitudeI: 0 } });
    expect(node(5)).toBeUndefined();
  });
});

describe("deduplication (#20)", () => {
  it("keeps exactly one record per node id across repeated adverts on every event path", () => {
    // Pins the incident shape from openclaw-meshcore #64: a node advertised
    // over and over must exist exactly once. The book is keyed by node number
    // and the id is derived from it, so re-adverts update in place.
    recordNodeInfo(ACCT, { num: 0x0a, user: { longName: "Fixture Node", shortName: "FIXN" }, lastHeard: 1700000000 });
    // The same node database replayed again on the next connect:
    recordNodeInfo(ACCT, { num: 0x0a, user: { longName: "Fixture Node", shortName: "FIXN" }, lastHeard: 1700000100 });
    recordUser(ACCT, { from: 0x0a, data: { longName: "Fixture Node" } });
    recordPosition(ACCT, { from: 0x0a, data: { latitudeI: 400000000, longitudeI: -80000000 } });
    recordMeshPacket(ACCT, { from: 0x0a, rxTime: 1790000000 }, 1790000100);
    const book = buildNodeBook(ACCT);
    expect(book.totalNodes).toBe(1);
    expect(book.nodes.map((n) => n.id)).toEqual(["!0000000a"]);
    expect(node(0x0a)).toMatchObject({ name: "Fixture Node", lat: 40, lon: -8, lastHeard: 1790000000 });
  });

  it("never grows the book when the same node database is replayed on every connect", () => {
    const replay = () => {
      for (let i = 1; i <= 50; i += 1) {
        recordNodeInfo(ACCT, { num: i, user: { longName: `Node ${i}` }, lastHeard: 1700000000 + i });
      }
    };
    replay();
    replay();
    replay();
    const book = buildNodeBook(ACCT);
    expect(book.totalNodes).toBe(50);
    expect(new Set(book.nodes.map((n) => n.id)).size).toBe(50);
  });

  it("persists no duplicate node ids — one row per node in the written file", () => {
    setNodeBookPathForTests(join(dir, "meshtastic-nodes.json"));
    // Fixed past timestamps: switch the age limit off for this test.
    setNodeBookExpiryDays(ACCT, 0);
    recordNodeInfo(ACCT, { num: 1, user: { longName: "One" } });
    recordNodeInfo(ACCT, { num: 1, user: { longName: "One" } });
    recordNodeInfo(ACCT, { num: 2, user: { longName: "Two" } });
    recordMeshPacket(ACCT, { from: 1, rxTime: 1790000000 }, 1790000000);
    flushNodeBookWrites();
    const file = readNodeBook(ACCT)!;
    expect(file.totalNodes).toBe(2);
    const ids = file.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id === "!00000001")).toHaveLength(1);
  });
});

describe("snapshot", () => {
  it("marks the gateway's own node, lists it first, then most recently heard", () => {
    recordNodeInfo(ACCT, { num: 10, lastHeard: 100 });
    recordNodeInfo(ACCT, { num: 11, lastHeard: 300 });
    recordNodeInfo(ACCT, { num: 12, lastHeard: 200 });
    setNodeBookSelf(ACCT, 12);
    const book = buildNodeBook(ACCT);
    expect(book.selfId).toBe("!0000000c");
    expect(book.nodes.map((n) => n.num)).toEqual([12, 11, 10]);
    expect(book.nodes[0].self).toBe(true);
  });

  it("counts nodes with a position and omits position fields otherwise", () => {
    recordNodeInfo(ACCT, { num: 1, position: { latitudeI: 510000000, longitudeI: -10000000 } });
    recordNodeInfo(ACCT, { num: 2 });
    const book = buildNodeBook(ACCT);
    expect(book.totalNodes).toBe(2);
    expect(book.withPosition).toBe(1);
    expect(node(2)).not.toHaveProperty("lat");
  });

  it("keeps accounts separate", () => {
    recordNodeInfo("default", { num: 1 });
    recordNodeInfo("attic", { num: 2 });
    expect(buildNodeBook("default").nodes.map((n) => n.num)).toEqual([1]);
    expect(buildNodeBook("attic").nodes.map((n) => n.num)).toEqual([2]);
  });

  it("truncates names by code point, never splitting a surrogate pair", () => {
    // 63 ASCII + one emoji: a UTF-16-unit cut at 64 would leave a lone high
    // surrogate; the stored name must stay well-formed either way.
    const longName = "a".repeat(63) + "\u{1F600}" + "b".repeat(10);
    recordNodeInfo(ACCT, { num: 42, user: { longName, shortName: "ab\u{1F600}cdefgh" } });
    const entry = node(42)!;
    expect([...entry.name].length).toBeLessThanOrEqual(64);
    expect(entry.name.isWellFormed()).toBe(true);
    expect([...entry.shortName].length).toBeLessThanOrEqual(8);
    expect(entry.shortName.isWellFormed()).toBe(true);
  });

  it("caps the book and evicts the least recently heard node, never self", () => {
    setNodeBookSelf(ACCT, 1);
    recordNodeInfo(ACCT, { num: 1, lastHeard: 0 });
    for (let i = 2; i <= NODE_BOOK_MAX_NODES; i += 1) {
      recordNodeInfo(ACCT, { num: i, lastHeard: 1000 + i });
    }
    recordNodeInfo(ACCT, { num: 999999, lastHeard: 5000 });
    const book = buildNodeBook(ACCT);
    expect(book.totalNodes).toBe(NODE_BOOK_MAX_NODES);
    expect(node(1)).toBeDefined();
    expect(node(2)).toBeUndefined();
    expect(node(999999)).toBeDefined();
  });

  it("evicts by lastHeard, not insertion order", () => {
    // Insertion order and recency deliberately disagree: node 7 is inserted
    // first but is the most recently heard; a FIFO mutation would evict it.
    recordNodeInfo(ACCT, { num: 7, lastHeard: 9999 });
    for (let i = 0; i < NODE_BOOK_MAX_NODES - 1; i += 1) {
      recordNodeInfo(ACCT, { num: 100 + i, lastHeard: 10 + i });
    }
    recordNodeInfo(ACCT, { num: 999999, lastHeard: 600 });
    expect(node(7)).toBeDefined();
    expect(node(100)).toBeUndefined();
    expect(node(999999)).toBeDefined();
  });

  it("protects self even when self-registration arrives after the book filled", () => {
    // Event-order race (PR #16 review): self's NodeInfo record arrives via the
    // ordinary replay with lastHeard 0 (a gateway never hears itself), so a
    // cap eviction BEFORE onMyNodeInfo marks it self makes it the prime
    // victim. Late registration must resurrect it, protected.
    recordNodeInfo(ACCT, { num: 1, lastHeard: 0 });
    for (let i = 2; i <= NODE_BOOK_MAX_NODES + 1; i += 1) {
      recordNodeInfo(ACCT, { num: i, lastHeard: 1000 + i });
    }
    expect(node(1)).toBeUndefined(); // evicted while still unprotected
    setNodeBookSelf(ACCT, 1);
    expect(node(1)).toBeDefined();
    expect(node(1)!.self).toBe(true);
    recordNodeInfo(ACCT, { num: 888888, lastHeard: 9000 });
    expect(node(1)).toBeDefined();
    expect(buildNodeBook(ACCT).totalNodes).toBeLessThanOrEqual(NODE_BOOK_MAX_NODES);
  });

  it("restores self's rich data (name/role/position) when resurrecting after the race", () => {
    // Same race, but self's record carries real metadata. Resurrection must
    // restore presence AND identity — a blank !00000001 entry for the rest of
    // the session is not good enough (re-review finding 1).
    recordNodeInfo(ACCT, {
      num: 1,
      lastHeard: 0,
      user: { longName: "Home Gateway", shortName: "HG", role: ROLE_ROUTER, hwModel: HELTEC_V3 },
      position: { latitudeI: 515007290, longitudeI: -1246250 },
    });
    for (let i = 2; i <= NODE_BOOK_MAX_NODES + 1; i += 1) {
      recordNodeInfo(ACCT, { num: i, lastHeard: 1000 + i });
    }
    expect(node(1)).toBeUndefined(); // evicted while unprotected
    setNodeBookSelf(ACCT, 1);
    const self = node(1)!;
    expect(self.self).toBe(true);
    expect(self.name).toBe("Home Gateway");
    expect(self.shortName).toBe("HG");
    expect(self.role).toBe("router");
    expect(self.hwModel).toBe("heltec_v3");
    expect(self.lat).toBeCloseTo(51.500729, 5);
    expect(self.lon).toBeCloseTo(-0.124625, 5);
  });
});

describe("persistence", () => {
  it("never resolves to the operator's real state dir under vitest", () => {
    // The invariant is "never the LIVE state dir", not "nothing under
    // ~/.openclaw": under the gateway's exec env TMPDIR itself points into
    // ~/.openclaw/tmp, and tests/setup.ts redirects it into a per-run root
    // there. Asserting the whole prefix makes the test environment-dependent.
    const realStateDir = join(homedir(), ".openclaw", "state");
    expect(nodeBookPath(ACCT).startsWith(realStateDir)).toBe(false);
    expect(nodeBookPath(ACCT)).toMatch(/meshtastic-nodes\.json$/);
    expect(nodeBookPath("attic")).toMatch(/meshtastic-nodes\.attic\.json$/);
  });

  it("a second write fully replaces the file — no evicted nodes resurrect on disk", () => {
    const path = join(dir, "meshtastic-nodes.json");
    setNodeBookPathForTests(path);
    recordNodeInfo(ACCT, { num: 1, lastHeard: 0 });
    flushNodeBookWrites();
    expect(readNodeBook(ACCT)!.nodes.map((n) => n.num)).toEqual([1]);
    // Fill past the cap so node 1 is evicted in memory, then flush again.
    for (let i = 2; i <= NODE_BOOK_MAX_NODES + 1; i += 1) {
      recordNodeInfo(ACCT, { num: i, lastHeard: 1000 + i });
    }
    flushNodeBookWrites();
    const disk = readNodeBook(ACCT)!;
    expect(disk.nodes.some((n) => n.num === 1)).toBe(false);
    expect(disk.totalNodes).toBe(NODE_BOOK_MAX_NODES);
  });

  it("throttles writes and flushes them to disk with owner-only permissions", () => {
    vi.useFakeTimers();
    const path = join(dir, "meshtastic-nodes.json");
    setNodeBookPathForTests(path);
    setNodeBookThrottleMsForTests(1000);
    recordNodeInfo(ACCT, { num: 42, user: { longName: "Answer" } });
    expect(readNodeBook(ACCT)).toBeUndefined();
    vi.advanceTimersByTime(1000);
    const file = readNodeBook(ACCT);
    expect(file?.version).toBe(1);
    expect(file?.nodes[0]).toMatchObject({ id: "!0000002a", name: "Answer" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("flushes pending changes immediately on demand (channel stop)", () => {
    setNodeBookPathForTests(join(dir, "nodes.json"));
    recordNodeInfo(ACCT, { num: 5 });
    flushNodeBookWrites();
    expect(readNodeBook(ACCT)?.totalNodes).toBe(1);
  });
});

describe("subscribeNodeBook", () => {
  function fakeEvents(names: string[]) {
    const handlers: Record<string, (payload: unknown) => void> = {};
    const events: Record<string, unknown> = {};
    for (const name of names) {
      events[name] = {
        subscribe: (fn: (payload: unknown) => void) => {
          handlers[name] = fn;
          return () => delete handlers[name];
        },
      };
    }
    return { events, handlers };
  }

  it("wires every node event the device exposes and returns unsubscribers", () => {
    const { events, handlers } = fakeEvents([
      "onNodeInfoPacket",
      "onUserPacket",
      "onPositionPacket",
      "onMeshPacket",
      "onMyNodeInfo",
    ]);
    const unsubs = subscribeNodeBook(ACCT, events);
    expect(unsubs).toHaveLength(5);
    handlers.onMyNodeInfo({ myNodeNum: 77 });
    handlers.onNodeInfoPacket({ num: 77, user: { longName: "Gateway" } });
    handlers.onPositionPacket({ from: 77, data: { latitudeI: 515007290, longitudeI: -1246250 } });
    expect(node(77)).toMatchObject({ self: true, name: "Gateway", lat: 51.500729 });
    for (const unsub of unsubs) unsub();
    expect(Object.keys(handlers)).toHaveLength(0);
  });

  it("tolerates devices without the node events (older library, test doubles)", () => {
    const { events } = fakeEvents(["onMeshPacket"]);
    expect(subscribeNodeBook(ACCT, events)).toHaveLength(1);
    expect(subscribeNodeBook(ACCT, {})).toHaveLength(0);
  });

  it("never lets a malformed payload throw into the device event loop", () => {
    const { events, handlers } = fakeEvents(["onNodeInfoPacket", "onMeshPacket"]);
    subscribeNodeBook(ACCT, events);
    expect(() => handlers.onNodeInfoPacket(null)).not.toThrow();
    expect(() => handlers.onMeshPacket({ from: "x" })).not.toThrow();
    expect(buildNodeBook(ACCT).totalNodes).toBe(0);
  });

  it("contains a payload that defeats the internal guards (getter throws)", () => {
    // Null/shape inputs are caught by the recorders' own guards; this one gets
    // past them and throws INSIDE the handler — only the subscribe wrapper's
    // try/catch contains it. A mutation deleting that wrapper fails this test.
    const { events, handlers } = fakeEvents(["onNodeInfoPacket"]);
    subscribeNodeBook(ACCT, events);
    const hostile = {
      get num() {
        throw new Error("boom");
      },
    };
    expect(() => handlers.onNodeInfoPacket(hostile)).not.toThrow();
    handlers.onNodeInfoPacket({ num: 42, user: { longName: "After" } });
    expect(node(42)).toBeDefined();
  });
});

describe("station statistics (B-48)", () => {
  const tel = (from: number, kind: string, value: Record<string, unknown>) => ({
    from,
    data: { variant: { case: kind, value } },
  });

  it("keeps device metrics from the connect replay without a time", () => {
    recordNodeInfo(ACCT, {
      num: 7,
      user: { longName: "Hilltop", shortName: "HILL" },
      deviceMetrics: { batteryLevel: 87, voltage: 4.012345, channelUtilization: 12.345, airUtilTx: 1.5, uptimeSeconds: 3600 },
    });
    expect(node(7)?.deviceMetrics).toEqual({
      batteryLevel: 87,
      voltage: 4.01,
      channelUtilization: 12.35,
      airUtilTx: 1.5,
      uptimeSeconds: 3600,
    });
  });

  it("stores live device telemetry with the receive time and drops out-of-range values", () => {
    recordTelemetry(ACCT, tel(7, "deviceMetrics", { batteryLevel: 250, voltage: 3.9, airUtilTx: Number.NaN }), 1_790_000_000);
    expect(node(7)?.deviceMetrics).toEqual({ voltage: 3.9, at: 1_790_000_000 });
  });

  it("does not let a later connect replay overwrite a live sample", () => {
    recordTelemetry(ACCT, tel(7, "deviceMetrics", { batteryLevel: 50 }), 1_790_000_000);
    recordNodeInfo(ACCT, { num: 7, deviceMetrics: { batteryLevel: 99 } });
    expect(node(7)?.deviceMetrics).toEqual({ batteryLevel: 50, at: 1_790_000_000 });
  });

  it("keeps the last reading of a weather sensor and drops impossible values", () => {
    recordTelemetry(ACCT, tel(7, "environmentMetrics", { temperature: -3.26, relativeHumidity: 81.44, barometricPressure: 0, lux: 5 }), 1_790_000_000);
    expect(node(7)?.environment).toEqual({ temperature: -3.3, relativeHumidity: 81.4, at: 1_790_000_000 });
    recordTelemetry(ACCT, tel(7, "environmentMetrics", { temperature: 900, relativeHumidity: Number.NaN, barometricPressure: "948" }), 1_790_000_060);
    recordTelemetry(ACCT, tel(8, "environmentMetrics", { lux: 5 }), 1_790_000_060);
    expect(node(7)?.environment?.at).toBe(1_790_000_000);
    expect(node(8)).toBeUndefined();
  });

  it("counts the packets that came in by radio, by kind", () => {
    resetPacketKindsForTests();
    let handler: ((p: unknown) => void) | undefined;
    subscribeNodeBook(ACCT, {
      onMeshPacket: { subscribe: (fn: (p: unknown) => void) => { handler = fn; return () => {}; } },
    });
    setNodeBookSelf(ACCT, 12);
    const position = { case: "decoded", value: { portnum: 3 } };
    handler!({ from: 7, payloadVariant: position });
    handler!({ from: 7, payloadVariant: { case: "encrypted", value: new Uint8Array([1]) } });
    handler!({ from: 12, payloadVariant: position }); // the own radio
    handler!({ from: 7, viaMqtt: true, payloadVariant: position }); // over the internet
    handler!({ from: "x", payloadVariant: position });
    expect(packetKinds(ACCT)?.counts).toEqual({ position: 1, hidden: 1 });
  });

  describe("LocalStats fields that the schema in @meshtastic/core does not know", () => {
    /** Bytes as newer firmware writes them, read with the schema that decodes received packets. */
    const received = (localStats: Record<string, number>) => {
      const sent = create(Telemetry.TelemetrySchema, { variant: { case: "localStats", value: localStats } });
      const schema = Protobuf.Telemetry.TelemetrySchema;
      return { from: 12, data: fromBinary(schema, toBinary(Telemetry.TelemetrySchema, sent)) };
    };

    it("keeps the noise floor and the dropped packets", () => {
      setNodeBookSelf(ACCT, 12);
      const packet = received({ numPacketsRx: 900, numTxDropped: 3, noiseFloor: -97 });
      expect(packet.data.variant.value).not.toHaveProperty("noiseFloor");
      recordTelemetry(ACCT, packet, 1_790_000_000);
      expect(node(12)?.localStats).toMatchObject({ numPacketsRx: 900, numTxDropped: 3, noiseFloor: -97 });
    });

    it("has no noise floor when the radio sends none or an impossible one", () => {
      setNodeBookSelf(ACCT, 12);
      for (const stats of [{ numPacketsRx: 1 }, { numPacketsRx: 1, noiseFloor: 0 }, { numPacketsRx: 1, noiseFloor: 40 }, { numPacketsRx: 1, noiseFloor: -4000 }]) {
        recordTelemetry(ACCT, received(stats), 1_790_000_000);
        expect(node(12)?.localStats).toMatchObject({ numPacketsRx: 1 });
        expect(node(12)?.localStats).not.toHaveProperty("noiseFloor");
      }
      recordTelemetry(ACCT, tel(12, "localStats", { numPacketsRx: 2, noiseFloor: 0 }), 1_790_000_100);
      expect(node(12)?.localStats).toEqual({ numPacketsRx: 2, at: 1_790_000_100 });
    });
  });

  it("accepts LocalStats only from the gateway's own radio", () => {
    setNodeBookSelf(ACCT, 12);
    recordTelemetry(ACCT, tel(7, "localStats", { numPacketsTx: 5 }), 1_790_000_000);
    expect(node(7)?.localStats).toBeUndefined();
    recordTelemetry(
      ACCT,
      tel(12, "localStats", { numPacketsTx: 40, numPacketsRx: 900, numOnlineNodes: 23, noiseFloor: -112, numTotalNodes: -1 }),
      1_790_000_100,
    );
    expect(node(12)?.localStats).toEqual({
      numPacketsTx: 40,
      numPacketsRx: 900,
      numOnlineNodes: 23,
      noiseFloor: -112,
      at: 1_790_000_100,
    });
  });

  it("ignores other telemetry kinds, empty values and invalid senders", () => {
    recordTelemetry(ACCT, tel(7, "airQualityMetrics", { temperature: 21 }));
    recordTelemetry(ACCT, tel(7, "deviceMetrics", {}));
    recordTelemetry(ACCT, tel(0xffffffff, "deviceMetrics", { batteryLevel: 10 }));
    recordTelemetry(ACCT, null);
    expect(buildNodeBook(ACCT).totalNodes).toBe(0);
  });

  it("is wired through subscribeNodeBook", () => {
    let handler: ((p: unknown) => void) | undefined;
    subscribeNodeBook(ACCT, {
      onTelemetryPacket: { subscribe: (fn: (p: unknown) => void) => { handler = fn; return () => {}; } },
    });
    handler!(tel(9, "deviceMetrics", { batteryLevel: 77 }));
    expect(node(9)?.deviceMetrics?.batteryLevel).toBe(77);
  });
});

// Firmware 2.8 sends the stored state of every node as ordinary packets after
// the config download. Field values as captured from a 2.8.3 node.
describe("GPS of the own radio", () => {
  const sent = { latitudeI: 514779000, longitudeI: -15000, time: 1000, satsInView: 9, PDOP: 140, groundSpeed: 4, groundTrack: 27_000_000 };

  it("takes satellites and movement from the own position packets only", () => {
    setNodeBookSelf(ACCT, 12);
    recordPosition(ACCT, { from: 12, data: sent }, 5000);
    recordPosition(ACCT, { from: 13, data: sent }, 5000);
    expect(node(12)?.gps).toEqual({ satellites: 9, pdop: 1.4, speedKmh: 4, courseDeg: 270, at: 5000 });
    expect(node(13)?.gps).toBeUndefined();
  });

  it("drops values that cannot be, and a replayed or older position", () => {
    setNodeBookSelf(ACCT, 12);
    recordPosition(ACCT, { from: 12, data: sent }, 5000, true);
    expect(node(12)?.gps).toBeUndefined();
    recordPosition(ACCT, { from: 12, data: { ...sent, satsInView: 0, PDOP: 0, groundSpeed: 1e9, groundTrack: -1 } }, 6000);
    expect(node(12)?.gps).toEqual({ at: 6000 });
    recordPosition(ACCT, { from: 12, data: { ...sent, time: 900 } }, 7000);
    expect(node(12)?.gps).toEqual({ at: 6000 });
  });

  it("knows the setting, also when it comes before the radio says who it is", () => {
    const handlers: Record<string, (p: unknown) => void> = {};
    const event = (name: string) => ({ subscribe: (fn: (p: unknown) => void) => ((handlers[name] = fn), () => {}) });
    subscribeNodeBook(ACCT, { onConfigPacket: event("config"), onMyNodeInfo: event("me") });
    const config = (value: Record<string, unknown>) => handlers.config!({ payloadVariant: { case: "position", value } });
    config({ gpsMode: 1, fixedPosition: false });
    handlers.config!({ payloadVariant: { case: "lora", value: { gpsMode: 0 } } });
    handlers.config!(undefined);
    handlers.me!({ myNodeNum: 12 });
    expect(node(12)?.gps).toEqual({ mode: "on" });
    for (const [value, mode] of [[{ gpsMode: 0 }, "off"], [{ gpsMode: 2 }, "none"], [{ gpsMode: 1, fixedPosition: true }, "fixed"], [{ gpsMode: 9 }, "fixed"]] as const) {
      config(value);
      expect(node(12)?.gps?.mode).toBe(mode);
    }
    recordPositionConfig(ACCT, null);
    expect(node(12)?.gps?.mode).toBe("fixed");
  });
});

describe("stored node state replayed by firmware 2.8", () => {
  /** Encoded with the 2.8 protobufs, decoded with the library's older ones, like on a real connection. */
  const received = (fields: Record<string, unknown>) =>
    fromBinary(
      Protobuf.Mesh.MeshPacketSchema as never,
      toBinary(
        Mesh.MeshPacketSchema,
        create(Mesh.MeshPacketSchema, {
          id: 500,
          from: 7,
          to: 0xffffffff,
          hopStart: 3,
          hopLimit: 3,
          priority: 10,
          transportMechanism: 1,
          payloadVariant: { case: "decoded", value: { portnum: 67, payload: new Uint8Array([18, 2, 8, 55]) } },
          ...fields,
        } as never),
      ),
    ) as Record<string, unknown>;

  function connect() {
    const handlers: Record<string, (p: unknown) => void> = {};
    const event = (name: string) => ({ subscribe: (fn: (p: unknown) => void) => ((handlers[name] = fn), () => {}) });
    subscribeNodeBook(ACCT, { onMeshPacket: event("raw"), onTelemetryPacket: event("telemetry") });
    return (packet: Record<string, unknown>, value: number, kind: "deviceMetrics" | "environmentMetrics" = "deviceMetrics") => {
      handlers.raw!(packet);
      handlers.telemetry!({
        id: packet.id,
        from: packet.from,
        data: { variant: { case: kind, value: kind === "deviceMetrics" ? { batteryLevel: value } : { temperature: value } } },
      });
    };
  }

  it("does not count as heard now when the radio gives no receive time", () => {
    connect()(received({}), 55);
    expect(node(7)?.lastHeard).toBe(0);
    expect(node(7)?.deviceMetrics).toEqual({ batteryLevel: 55 });
  });

  it("uses the receive time as last heard and leaves the metrics without a time", () => {
    connect()(received({ rxTime: 1_790_000_000 }), 55);
    expect(node(7)?.lastHeard).toBe(1_790_000_000);
    expect(node(7)?.deviceMetrics).toEqual({ batteryLevel: 55 });
  });

  it("never replaces a live sample, and a live packet after it is live again", () => {
    const deliver = connect();
    deliver(received({ id: 1, rxRssi: -90 }), 80);
    deliver(received({ id: 2 }), 55);
    expect(node(7)?.deviceMetrics).toMatchObject({ batteryLevel: 80, at: expect.any(Number) });
    deliver(received({ id: 3, rxRssi: -90 }), 79);
    expect(node(7)?.deviceMetrics?.batteryLevel).toBe(79);
  });

  it("does not count as a received packet or as a new weather reading", () => {
    resetPacketKindsForTests();
    const deliver = connect();
    deliver(received({ id: 1 }), 12, "environmentMetrics");
    expect(packetKinds(ACCT)).toBeUndefined();
    expect(node(7)?.environment).toBeUndefined();
    deliver(received({ id: 2, rxRssi: -90 }), 13, "environmentMetrics");
    deliver(received({ id: 3 }), 12, "environmentMetrics");
    expect(packetKinds(ACCT)?.counts).toEqual({ telemetry: 1 });
    expect(node(7)?.environment).toMatchObject({ temperature: 13 });
  });

  it.each([
    ["heard over LoRa", { rxRssi: -101 }],
    ["heard over MQTT", { transportMechanism: 5 }],
    ["heard over UDP multicast", { transportMechanism: 6 }],
    ["from firmware without the transport field", { transportMechanism: 0 }],
    ["direct to this node", { to: 12 }],
  ])("still counts a packet %s as heard now", (_name, fields) => {
    const before = Math.floor(Date.now() / 1000);
    connect()(received(fields), 55);
    expect(node(7)?.lastHeard).toBeGreaterThanOrEqual(before);
    expect(node(7)?.deviceMetrics?.at).toBeGreaterThanOrEqual(before);
  });
});

describe("node book age limit (nodeBookExpiryDays)", () => {
  const NOW_S = 1_800_000_000;
  const DAY = 86_400;

  // recordNodeInfo clamps lastHeard to the wall clock, so pin it to NOW_S.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_S * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
    resetNodeBookForTests();
  });

  it("removes nodes not heard for 30 days by default, keeps self and unknown times", () => {
    recordNodeInfo(ACCT, { num: 1, user: { longName: "Recent" }, lastHeard: NOW_S - 2 * DAY });
    recordNodeInfo(ACCT, { num: 2, user: { longName: "Old" }, lastHeard: NOW_S - 31 * DAY });
    recordNodeInfo(ACCT, { num: 3, user: { longName: "Unknown" } });
    recordNodeInfo(ACCT, { num: 4, user: { longName: "Radio clock unset" }, lastHeard: 1_000 });
    recordNodeInfo(ACCT, { num: 5, user: { longName: "Self" }, lastHeard: NOW_S - 400 * DAY });
    setNodeBookSelf(ACCT, 5);
    expect(expireNodeBook(ACCT, NOW_S)).toBe(1);
    expect(buildNodeBook(ACCT).nodes.map((n) => n.num).sort()).toEqual([1, 3, 4, 5]);
  });

  it("honours a configured limit and 0 = never", () => {
    recordNodeInfo(ACCT, { num: 1, lastHeard: NOW_S - 8 * DAY });
    setNodeBookExpiryDays(ACCT, 0);
    expect(expireNodeBook(ACCT, NOW_S)).toBe(0);
    setNodeBookExpiryDays(ACCT, 7);
    expect(expireNodeBook(ACCT, NOW_S)).toBe(1);
    expect(buildNodeBook(ACCT).nodes).toHaveLength(0);
  });

  it("falls back to the default for invalid values", () => {
    recordNodeInfo(ACCT, { num: 1, lastHeard: NOW_S - 31 * DAY });
    setNodeBookExpiryDays(ACCT, -3);
    expect(expireNodeBook(ACCT, NOW_S)).toBe(1);
  });

  it("clamps a NodeInfo lastHeard from a future radio clock, so the entry still ages", () => {
    recordNodeInfo(ACCT, { num: 7, lastHeard: NOW_S + 365 * DAY }, NOW_S);
    expect(buildNodeBook(ACCT).nodes[0]?.lastHeard).toBe(NOW_S + 300);
    expect(expireNodeBook(ACCT, NOW_S + 31 * DAY)).toBe(1);
  });

  it("keeps the key pin of an expired node", () => {
    setKeyBookPathForTests(join(dir, "meshtastic-keys.json"));
    const key = Buffer.alloc(32, 0x42).toString("base64");
    recordNodeInfo(ACCT, { num: 9, lastHeard: NOW_S - 60 * DAY });
    observeNodeKey(ACCT, 9, key, "nodeinfo");
    expect(getNodeKeyPin(ACCT, 9)?.publicKey).toBe(key);
    expect(expireNodeBook(ACCT, NOW_S)).toBe(1);
    expect(buildNodeBook(ACCT).nodes).toHaveLength(0);
    expect(getNodeKeyPin(ACCT, 9)?.publicKey).toBe(key);
  });
});

