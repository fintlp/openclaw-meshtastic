import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Protobuf } from "@meshtastic/core";
import { cleanMeshName } from "./mesh-text.js";
import { formatMeshtasticNodeId } from "./normalize.js";
import { countPacket, packetKindOf } from "./packet-kinds.js";
import { pluginStateDir } from "./state-dir.js";
import type { MeshtasticSenderIdentity } from "./types.js";
import {
  LOCAL_STATS_NOISE_FLOOR_FIELD,
  LOCAL_STATS_NUM_TX_DROPPED_FIELD,
  readIsLoraPacket,
  readUnknownInt32,
  readUnknownUint32,
} from "./unknown-fields.js";

/**
 * Agent-readable node book (#15): every node the radio knows, with names,
 * role, hardware and last known position. Zero airtime: filled passively
 * from the node database the radio replays on connect and from live packets.
 *
 * Persisted per account: the default account uses `meshtastic-nodes.json`,
 * named accounts `meshtastic-nodes.<accountId>.json`. Writes are throttled
 * (default 60 s) and flushed on channel stop.
 *
 * Timestamp rule: `lastHeard` only ever comes from the radio's own NodeInfo
 * value or from a live MeshPacket's rxTime. The library stamps the replayed
 * position and user events with the current time, so those are never used as
 * "heard" evidence. Firmware 2.8 also replays stored positions and telemetry
 * as MeshPackets after the config download; see isReplayedNodeState.
 */
export type MeshtasticNodeRecord = {
  /** Node id in Meshtastic notation, e.g. "!a1b2c3d4". */
  id: string;
  /** Node number (the 32-bit address). */
  num: number;
  /** Long name, falling back to short name, then the id. */
  name: string;
  shortName: string;
  /** Device role (client, router, repeater, ...), lower-case; null if unknown. */
  role: string | null;
  /** Hardware model name, e.g. "heltec_v3"; null if unknown. */
  hwModel: string | null;
  /** True for the node this gateway is connected to. */
  self: boolean;
  /** Decimal degrees; absent when the node has shared no position. */
  lat?: number;
  lon?: number;
  /** Metres above mean sea level, when reported. */
  altitude?: number;
  /** Epoch seconds from the node's own clock when the position was taken, if set. */
  positionTime?: number;
  /** 32 = full precision; lower values mean the channel deliberately coarsened it. */
  precisionBits?: number;
  /** Epoch seconds the radio last heard this node; 0 when unknown. */
  lastHeard: number;
  /** SNR of the last packet heard from this node, in dB. */
  snr?: number;
  /** Hops between this gateway and the node, when known. */
  hopsAway?: number;
  /** True when the node was only heard via MQTT, not over the air. */
  viaMqtt: boolean;
  /** Base64 X25519 public key pinned for this node (issue #7 keybook), when known. */
  publicKey?: string;
  /** Epoch seconds when the pinned key was first observed. */
  keyFirstSeenAt?: number;
  /** True when the operator confirmed this key out-of-band (pkiManuallyVerified). */
  keyManuallyVerified?: boolean;
  /**
   * Last device metrics the node reported (B-48): from the radio's node
   * database on connect, or from a live device telemetry packet. Unverified:
   * any holder of the channel key can send telemetry under any node number.
   */
  deviceMetrics?: MeshtasticDeviceMetrics;
  /** What a sensor of the node measured last. Unverified like the device metrics. */
  environment?: MeshtasticEnvironment;
  /** Own radio only: the firmware's local counters (LocalStats), sent to the client about every 15 minutes. */
  localStats?: MeshtasticLocalStats;
  /** Own radio only: what it says about its GPS. */
  gps?: MeshtasticOwnGps;
};

export type MeshtasticOwnGps = {
  /** "fixed": somebody entered the position by hand. "none": the radio has no GPS. Missing until its settings arrive. */
  mode?: "on" | "off" | "none" | "fixed";
  /** Satellites, from the last position that the radio sent to the mesh. The same packet has the next three. */
  satellites?: number;
  /** Position dilution of precision; lower is better. */
  pdop?: number;
  /** Ground speed in km/h. */
  speedKmh?: number;
  /** Direction of movement in degrees, 0 is north. */
  courseDeg?: number;
  /** Epoch seconds the gateway received that packet. */
  at?: number;
};

export type MeshtasticDeviceMetrics = {
  /** Battery percent; 101 means powered without a battery reading. */
  batteryLevel?: number;
  /** Battery voltage in volts. */
  voltage?: number;
  /** Channel utilization percent seen by the node. */
  channelUtilization?: number;
  /** The node's own transmit share of the last hour, percent. */
  airUtilTx?: number;
  uptimeSeconds?: number;
  /** Epoch seconds the gateway received these live; missing when they came from the radio's node database. */
  at?: number;
};

export type MeshtasticEnvironment = {
  /** Degrees Celsius. */
  temperature?: number;
  /** Percent. */
  relativeHumidity?: number;
  /** hPa at the height of the sensor, not reduced to sea level. */
  barometricPressure?: number;
  /** Epoch seconds the gateway received them. */
  at: number;
};

export type MeshtasticLocalStats = {
  uptimeSeconds?: number;
  channelUtilization?: number;
  airUtilTx?: number;
  numPacketsTx?: number;
  numPacketsRx?: number;
  numPacketsRxBad?: number;
  numOnlineNodes?: number;
  numTotalNodes?: number;
  numRxDupe?: number;
  numTxRelay?: number;
  numTxRelayCanceled?: number;
  numTxDropped?: number;
  /** Average noise floor in dBm. */
  noiseFloor?: number;
  /** Epoch seconds the gateway received them. */
  at: number;
};

export type MeshtasticNodeBookFile = {
  version: 1;
  /** ISO 8601 timestamp when the file was written. */
  generatedAt: string;
  accountId: string;
  /** Id of this gateway's own node, when known. */
  selfId: string | null;
  totalNodes: number;
  withPosition: number;
  /** Most recently heard first. */
  nodes: MeshtasticNodeRecord[];
};

/** Bounded so a large mesh (or a hostile flood of node numbers) cannot grow the file without limit. */
export const NODE_BOOK_MAX_NODES = 500;
const DEFAULT_THROTTLE_MS = 60_000;

type NodeState = Omit<MeshtasticNodeRecord, "id" | "name" | "self"> & { longName: string };

const books = new Map<string, Map<number, NodeState>>();
const selfNums = new Map<string, number>();
/** GPS setting of the own radio. Kept apart from its record, because it can arrive before the radio says who it is. */
const gpsModes = new Map<string, NonNullable<MeshtasticOwnGps["mode"]>>();
/**
 * Last few evicted entries per account. At cap-saturation during the connect
 * replay, the gateway's own record can be evicted BEFORE onMyNodeInfo marks
 * it as self; the tombstone lets a late setNodeBookSelf resurrect it WITH its
 * names/role/position instead of as a blank entry (re-review finding 1).
 */
const recentEvictions = new Map<string, Array<{ num: number; state: NodeState }>>();
const EVICTION_TOMBSTONE_MAX = 8;

// ---------------------------------------------------------------------------
// Key book (issue #7, phase 1): per-node X25519 public-key pins
// ---------------------------------------------------------------------------
//
// First-seen pinning with continuity that survives restarts AND radio-side
// nodeDB eviction: the firmware forgets and re-learns (a fresh TOFU window on
// the radio); this store does not. Pins are learned from NodeInfo adverts
// (User.public_key) and from the provenance the firmware stamps on decoded
// PKI packets (MeshPacket.public_key). First-seen wins: a later different key
// for the same node number is NEVER adopted silently — it produces a
// structured mismatch record and a distinct log line, and the node degrades
// to "mismatch" until the operator re-pins (pkiRepin) after a legitimate
// rotation. Trust root caveat: every pin ultimately rests on what the
// attached radio's firmware told us — see README "Sender identity".

/** Sources a key observation can arrive from. */
export type NodeKeySource = "nodeinfo" | "user-packet" | "pki-packet";

export type MeshtasticKeyMismatch = {
  accountId: string;
  nodeNum: number;
  /** Node id in Meshtastic notation, e.g. "!a1b2c3d4". */
  nodeId: string;
  /** Fingerprint of the stored first-seen pin (kept). */
  pinnedKeyFp: string;
  /** Fingerprint of the conflicting observed key (rejected). */
  observedKeyFp: string;
  source: NodeKeySource;
  /** Epoch milliseconds. */
  at: number;
};

export type NodeKeyObservation = {
  /** pinned = new first-seen pin; match = continuity confirmed; mismatch = conflict, pin kept.
   *  saturated = store full of manually verified pins, no pin written (first-contact grade). */
  status: "pinned" | "match" | "mismatch" | "saturated";
  /** Fingerprint of the observed key. */
  keyFp: string;
  /** Fingerprint of the stored pin, set on mismatch. */
  pinnedKeyFp?: string;
  /**
   * True when crc32(public key) != the node number. On firmware 2.8+ the node
   * number IS the key's crc32, so an inconsistency is an anomaly there — but
   * pre-2.8 nodes derive numbers from the MAC and legitimately mismatch.
   * Weak signal only, never proof: crc32 is a linear checksum.
   */
  crc32Anomaly: boolean;
};

type KeyPin = {
  num: number;
  /** Base64-encoded 32-byte X25519 public key. */
  publicKey: string;
  /** Epoch seconds. */
  firstSeenAt: number;
  /** Epoch seconds of the last continuity-confirmed observation. */
  lastSeenAt: number;
  manuallyVerified: boolean;
};

/**
 * Eviction tombstone (issue #7 security fix). Remembering what a pin WAS when
 * it is evicted closes the pin-flood attack: an attacker who floods the pin
 * store to evict a victim's pin could otherwise re-advertise under the
 * victim's node number with an attacker-held key and win a fresh first-seen
 * pin graded pki-verified. With a tombstone, the SAME key re-verifies, and a
 * DIFFERENT key is a mismatch until the operator re-pins (pkiRepin).
 */
type KeyTombstone = {
  num: number;
  /**
   * The full evicted public key (base64). Comparing full key bytes is the
   * whole point: a truncated fingerprint is not identity — an attacker who
   * knows the victim's key could grind a 2^48 colliding key and be granted
   * silent continuity restoration. Optional only for legacy entries written
   * before this field existed.
   */
  key?: string;
  /** Fingerprint of the evicted pin's key (display/logs). */
  keyFp: string;
  /** Epoch seconds. */
  evictedAt: number;
};

type MeshtasticKeyBookFile = {
  version: 2;
  generatedAt: string;
  accountId: string;
  pins: Array<{
    num: number;
    publicKey: string;
    firstSeenAt: number;
    lastSeenAt: number;
    manuallyVerified: boolean;
  }>;
  /** Eviction tombstones (bounded) — see the doc comment on KeyTombstone. */
  evicted: Array<{ num: number; key?: string; keyFp: string; evictedAt: number }>;
  /** Last operator re-pin time per node (epoch seconds), for idempotency. */
  repins: Array<{ num: number; lastRepinAt: number }>;
};

/**
 * Generous bound — ten times a healthy mesh. Eviction prefers the
 * least-recently-seen non-verified pin and is sink-logged: a lost pin is a
 * re-opened TOFU window, so it must never happen silently.
 */
export const KEY_BOOK_MAX_PINS = 2000;
/** Tombstones outlive the pins they describe; generous so flood eviction is not lost. */
export const KEY_TOMBSTONE_MAX = 50000;
const KEY_MISMATCH_MAX_RECORDS = 50;

const keyPins = new Map<string, Map<number, KeyPin>>();
const keyTombstones = new Map<string, Map<number, KeyTombstone>>();
const keyRepinMarkers = new Map<string, Map<number, number>>();
/** One saturation log line per account, not per packet. */
const saturationLogged = new Set<string>();
const keyPinsLoaded = new Set<string>();
const keyMismatches = new Map<string, MeshtasticKeyMismatch[]>();
/** Dedupe: only log/save a mismatch when the (node, observed, pinned) triple changes. */
const lastMismatchTriple = new Map<string, string>();
let keyEventSink: ((line: string) => void) | null = null;
let keyTestPath: string | undefined;

/**
 * The key the attached node's own database holds for each sender (#90),
 * together with the keybook verdict for that sighting. Fed ONLY by sources
 * that reflect the node database: the NodeInfo replay on connect and PKI
 * packet provenance (the node stamps the key it decrypted with). Never by
 * User/NodeInfo packets from the mesh: anyone can send those for any node
 * number, and the node may ignore them, so they say nothing about the key
 * firmware 2.8 used to verify a signature. In memory only: the node replays
 * its database on every connect.
 */
type ObservedKey = {
  key: string;
  status: NodeKeyObservation["status"];
  crc32Anomaly: boolean;
};
const OBSERVED_KEYS_MAX = 4000;
const observedKeys = new Map<string, Map<number, ObservedKey>>();
/** Sources that reflect the attached node's database (see observedKeys). */
const NODE_DB_KEY_SOURCES: ReadonlySet<NodeKeySource> = new Set(["nodeinfo", "pki-packet"]);
/**
 * Senders with a key mismatch (from ANY source, mesh adverts included) seen
 * since their last clean node-database sighting. While set, a signature claim
 * for that sender is never shown as signed.
 */
const signedSuspect = new Map<string, Set<number>>();
/**
 * Cap on the suspect set: senders with made-up node numbers must not grow it
 * without limit. It fails closed. Once an account is over the cap, individual
 * senders are no longer tracked and NO signature claim is shown as signed for
 * that account until the Gateway restarts.
 */
export const SIGNED_SUSPECT_MAX = 20000;
const signedSuspectOverflow = new Set<string>();

function markSignedSuspect(accountId: string, num: number): void {
  if (signedSuspectOverflow.has(accountId)) {
    return;
  }
  const set = suspectSetFor(accountId);
  set.add(num);
  if (set.size > SIGNED_SUSPECT_MAX) {
    signedSuspectOverflow.add(accountId);
    signedSuspect.delete(accountId);
    emitKeyEvent(
      `[${accountId}] more than ${SIGNED_SUSPECT_MAX} senders with conflicting keys: signatures ` +
        `are not shown as signed for any sender on this account until the Gateway restarts`,
    );
  }
}

function suspectSetFor(accountId: string): Set<number> {
  let set = signedSuspect.get(accountId);
  if (!set) {
    set = new Set();
    signedSuspect.set(accountId, set);
  }
  return set;
}

function rememberObservedKey(accountId: string, num: number, entry: ObservedKey): void {
  let book = observedKeys.get(accountId);
  if (!book) {
    book = new Map();
    observedKeys.set(accountId, book);
  }
  book.delete(num); // refresh recency
  book.set(num, entry);
  if (book.size > OBSERVED_KEYS_MAX) {
    const oldest = book.keys().next().value;
    if (oldest !== undefined) {
      book.delete(oldest);
    }
  }
}

let testPath: string | undefined;
let throttleMs = DEFAULT_THROTTLE_MS;
let throttleTimer: ReturnType<typeof setTimeout> | null = null;
const pending = new Set<string>();

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/**
 * Enum number -> lower-case name. A number the pinned library does not know
 * yet (newer hardware, e.g. the Heltec V4 in @meshtastic/core 2.6.7) becomes
 * `<prefix>_<n>` instead of being dropped.
 */
function enumName(table: unknown, value: unknown, prefix: string, unsetIsZero: boolean): string | null {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null;
  }
  if (unsetIsZero && value === 0) {
    return null;
  }
  const name = table && typeof table === "object" ? (table as Record<number, unknown>)[value] : undefined;
  return typeof name === "string" ? name.toLowerCase() : `${prefix}_${value}`;
}

function roleName(role: unknown): string | null {
  // Role 0 is CLIENT (a real role), not "unset".
  const config = (Protobuf as unknown as { Config?: { Config_DeviceConfig_Role?: unknown } }).Config;
  return enumName(config?.Config_DeviceConfig_Role, role, "role", false);
}

function hwModelName(model: unknown): string | null {
  // HardwareModel 0 is UNSET.
  const mesh = (Protobuf as unknown as { Mesh?: { HardwareModel?: unknown } }).Mesh;
  return enumName(mesh?.HardwareModel, model, "model", true);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Position protobuf -> decimal degrees. `latitudeI`/`longitudeI` are degrees
 * x 1e7. (0, 0) and out-of-range values mean "no position".
 */
export type DecodedPosition = {
  lat: number;
  lon: number;
  altitude?: number;
  positionTime?: number;
  precisionBits?: number;
};

export function decodePosition(position: unknown): DecodedPosition | null {
  if (!position || typeof position !== "object") {
    return null;
  }
  const p = position as Record<string, unknown>;
  if (!finite(p.latitudeI) || !finite(p.longitudeI)) {
    return null;
  }
  if (p.latitudeI === 0 && p.longitudeI === 0) {
    return null;
  }
  const lat = Math.round(p.latitudeI) / 1e7;
  const lon = Math.round(p.longitudeI) / 1e7;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return null;
  }
  const out: DecodedPosition = { lat, lon };
  if (finite(p.altitude) && p.altitude !== 0) out.altitude = p.altitude;
  if (finite(p.time) && p.time > 0) out.positionTime = p.time;
  if (finite(p.precisionBits) && p.precisionBits > 0) out.precisionBits = p.precisionBits;
  return out;
}

function validNodeNum(num: unknown): num is number {
  // 0 is unset; 0xFFFFFFFF is the broadcast address, never a real node.
  return finite(num) && Number.isInteger(num) && num > 0 && num < 0xffffffff;
}

// ---------------------------------------------------------------------------
// Key book helpers (issue #7)
// ---------------------------------------------------------------------------

/** 32 bytes exactly: X25519 public keys. Anything else is not key material. */
export function meshtasticKeyBytesToBase64(bytes: unknown): string | null {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) {
    return null;
  }
  return Buffer.from(bytes).toString("base64");
}

function base64ToKeyBytes(b64: string): Uint8Array | null {
  if (typeof b64 !== "string" || b64.length === 0 || b64.length > 64) {
    return null;
  }
  const buf = Buffer.from(b64, "base64");
  return buf.length === 32 ? new Uint8Array(buf) : null;
}

/** Short key fingerprint for logs/annotations — full keys are never logged. */
export function meshtasticKeyFingerprint(keyBytes: Uint8Array): string {
  return createHash("sha256").update(keyBytes).digest("hex").slice(0, 12);
}

// CRC-32 (IEEE 802.3, reflected — the zlib layout). Firmware 2.8+ derives the
// node number as crc32(public_key); used here ONLY as a weak anomaly signal,
// never as proof of anything (linear checksum, trivial preimage).
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32ForNodeKey(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = CRC32_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function bookFor(accountId: string): Map<number, NodeState> {
  let book = books.get(accountId);
  if (!book) {
    book = new Map();
    books.set(accountId, book);
  }
  return book;
}

/** Long name of a node from the node book, or undefined if unknown. Read-only: never creates an entry. */
export function getNodeLongName(accountId: string, num: number): string | undefined {
  const name = books.get(accountId)?.get(num)?.longName;
  return name ? name : undefined;
}

/** Last-heard time and device metrics of one node, or of the own radio without `num`. Read-only: never creates an entry. */
export function readLiveNode(
  accountId: string,
  num = selfNums.get(accountId),
): Pick<MeshtasticNodeRecord, "lastHeard" | "deviceMetrics"> | undefined {
  return num === undefined ? undefined : books.get(accountId)?.get(num);
}

/** Evict the least-recently-heard node that is not this account's self node. */
function evictOldestNonSelf(book: Map<number, NodeState>, accountId: string): boolean {
  let oldestNum: number | null = null;
  let oldestHeard = Number.POSITIVE_INFINITY;
  const self = selfNums.get(accountId);
  for (const [n, s] of book) {
    if (n !== self && s.lastHeard < oldestHeard) {
      oldestHeard = s.lastHeard;
      oldestNum = n;
    }
  }
  if (oldestNum === null) {
    return false;
  }
  const tombstones = recentEvictions.get(accountId) ?? [];
  tombstones.push({ num: oldestNum, state: book.get(oldestNum)! });
  if (tombstones.length > EVICTION_TOMBSTONE_MAX) {
    tombstones.shift();
  }
  recentEvictions.set(accountId, tombstones);
  book.delete(oldestNum);
  return true;
}

/** Default age limit for the node book, in days (nodeBookExpiryDays). */
export const DEFAULT_NODE_BOOK_EXPIRY_DAYS = 30;
const DAY_SECONDS = 86_400;
/**
 * lastHeard values below this (2020-09-13) are treated as unknown: a radio
 * without a time source can report small or zero epochs, and those must
 * never make a node look ancient.
 */
const MIN_PLAUSIBLE_EPOCH_S = 1_600_000_000;
const expiryDaysByAccount = new Map<string, number>();

/** Set the age limit for one account (0 = never). Invalid values fall back to the default. */
export function setNodeBookExpiryDays(accountId: string, days: number | undefined): void {
  const value =
    typeof days === "number" && Number.isInteger(days) && days >= 0 && days <= 3650
      ? days
      : DEFAULT_NODE_BOOK_EXPIRY_DAYS;
  expiryDaysByAccount.set(accountId, value);
}

/**
 * Remove nodes not heard for the account's expiry period. Never removes the
 * gateway's own node or a node whose last-heard time is unknown or not a
 * plausible epoch. Key pins live in their own store and are not touched.
 * Returns the number of removed nodes.
 */
export function expireNodeBook(accountId: string, nowSeconds = Math.floor(Date.now() / 1000)): number {
  const days = expiryDaysByAccount.get(accountId) ?? DEFAULT_NODE_BOOK_EXPIRY_DAYS;
  if (days === 0) return 0;
  const book = books.get(accountId);
  if (!book) return 0;
  const cutoff = nowSeconds - days * DAY_SECONDS;
  const self = selfNums.get(accountId);
  let removed = 0;
  for (const [num, state] of book) {
    if (num === self) continue;
    if (state.lastHeard < MIN_PLAUSIBLE_EPOCH_S) continue;
    if (state.lastHeard < cutoff) {
      book.delete(num);
      removed += 1;
    }
  }
  return removed;
}

function upsert(accountId: string, num: number): NodeState | null {
  const book = bookFor(accountId);
  const existing = book.get(num);
  if (existing) {
    return existing;
  }
  if (book.size >= NODE_BOOK_MAX_NODES) {
    // Evict the least recently heard node to make room.
    if (!evictOldestNonSelf(book, accountId)) {
      return null;
    }
  }
  const fresh: NodeState = {
    num,
    longName: "",
    shortName: "",
    role: null,
    hwModel: null,
    lastHeard: 0,
    viaMqtt: false,
  };
  book.set(num, fresh);
  return fresh;
}

function applyUser(state: NodeState, user: unknown): void {
  if (!user || typeof user !== "object") {
    return;
  }
  const u = user as Record<string, unknown>;
  // Both names are cleaned before the cut, so hidden characters cannot use up
  // the visible part. A name that is empty after that keeps the old one.
  const longName = typeof u.longName === "string" ? cleanMeshName(u.longName) : "";
  if (longName) {
    // Truncate by code point, never UTF-16 code unit: a lone surrogate in
    // stored JSON serializes as an ill-formed \uD8xx escape — and a stored
    // node name can boomerang back onto the mesh inside an agent reply.
    state.longName = [...longName].slice(0, 64).join("");
  }
  const shortName = typeof u.shortName === "string" ? cleanMeshName(u.shortName) : "";
  if (shortName) {
    state.shortName = [...shortName].slice(0, 8).join("");
  }
  const role = roleName(u.role);
  if (role) state.role = role;
  const hw = hwModelName(u.hwModel);
  if (hw) state.hwModel = hw;
}

function applyPosition(state: NodeState, position: unknown): boolean {
  const decoded = decodePosition(position);
  if (!decoded) {
    return false;
  }
  // Never let an older position (by the node's own clock) overwrite a newer one.
  if (
    decoded.positionTime !== undefined &&
    state.positionTime !== undefined &&
    decoded.positionTime < state.positionTime
  ) {
    return false;
  }
  state.lat = decoded.lat;
  state.lon = decoded.lon;
  state.altitude = decoded.altitude;
  state.positionTime = decoded.positionTime;
  state.precisionBits = decoded.precisionBits;
  return true;
}

function markChanged(accountId: string): void {
  pending.add(accountId);
  if (throttleTimer) {
    return;
  }
  throttleTimer = setTimeout(flushNodeBookWrites, throttleMs);
  throttleTimer.unref?.();
}

// ---------------------------------------------------------------------------
// Event handlers (exported for tests; wired by subscribeNodeBook)
// ---------------------------------------------------------------------------

/** FromRadio NodeInfo: the radio's node database, replayed on every connect. */
export function recordNodeInfo(accountId: string, info: unknown, nowSeconds?: number): void {
  if (!info || typeof info !== "object") return;
  const n = info as Record<string, unknown>;
  if (!validNodeNum(n.num)) return;
  const state = upsert(accountId, n.num);
  if (!state) return;
  applyUser(state, n.user);
  observeAdvertKey(accountId, n.num, n.user, "nodeinfo");
  applyPosition(state, n.position);
  if (finite(n.lastHeard)) {
    // Same clamp as live packets: a radio clock far in the future must not pin
    // the entry as "heard forever" and keep it out of the age limit.
    const now = nowSeconds ?? Math.floor(Date.now() / 1000);
    const heard = Math.min(n.lastHeard, now + 300);
    if (heard > state.lastHeard) state.lastHeard = heard;
  }
  if (finite(n.snr) && n.snr !== 0) state.snr = n.snr;
  if (finite(n.hopsAway)) state.hopsAway = n.hopsAway;
  if (typeof n.viaMqtt === "boolean") state.viaMqtt = n.viaMqtt;
  // The radio's stored metrics have no timestamp. Never let them replace a
  // live sample the gateway received itself.
  const metrics = decodeDeviceMetrics(n.deviceMetrics);
  if (metrics && state.deviceMetrics?.at === undefined) state.deviceMetrics = metrics;
  markChanged(accountId);
}

const METRIC_RANGES: Record<keyof Omit<MeshtasticDeviceMetrics, "at">, [number, number]> = {
  batteryLevel: [0, 101],
  voltage: [0, 100],
  channelUtilization: [0, 100],
  airUtilTx: [0, 100],
  uptimeSeconds: [0, 0xffffffff],
};

const LOCAL_STATS_KEYS = [
  "uptimeSeconds",
  "channelUtilization",
  "airUtilTx",
  "numPacketsTx",
  "numPacketsRx",
  "numPacketsRxBad",
  "numOnlineNodes",
  "numTotalNodes",
  "numRxDupe",
  "numTxRelay",
  "numTxRelayCanceled",
  "numTxDropped",
  "noiseFloor",
] as const;

/** Finite, in-range numbers only; anything else from the radio is dropped. */
function decodeDeviceMetrics(value: unknown): Omit<MeshtasticDeviceMetrics, "at"> | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const out: Omit<MeshtasticDeviceMetrics, "at"> = {};
  for (const [key, [min, max]] of Object.entries(METRIC_RANGES)) {
    const n = v[key];
    if (finite(n) && n >= min && n <= max) {
      out[key as keyof typeof out] = Math.round(n * 100) / 100;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Wider than any weather, but enough to drop a broken sensor and nonsense. */
const ENVIRONMENT_RANGES: Record<keyof Omit<MeshtasticEnvironment, "at">, [number, number]> = {
  temperature: [-90, 90],
  relativeHumidity: [0, 100],
  barometricPressure: [300, 1100],
};

function decodeEnvironment(value: unknown): Omit<MeshtasticEnvironment, "at"> | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const out: Omit<MeshtasticEnvironment, "at"> = {};
  for (const [key, [min, max]] of Object.entries(ENVIRONMENT_RANGES)) {
    const n = v[key];
    if (finite(n) && n >= min && n <= max) {
      out[key as keyof typeof out] = Math.round(n * 10) / 10;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function decodeLocalStats(value: unknown): Omit<MeshtasticLocalStats, "at"> | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const out: Omit<MeshtasticLocalStats, "at"> = {};
  // @meshtastic/core 2.6.7 decodes with an older schema that ends before these two.
  const newer: Record<string, unknown> = {
    numTxDropped: readUnknownUint32(value, LOCAL_STATS_NUM_TX_DROPPED_FIELD),
    noiseFloor: readUnknownInt32(value, LOCAL_STATS_NOISE_FLOOR_FIELD),
  };
  for (const key of LOCAL_STATS_KEYS) {
    const n = v[key] ?? newer[key];
    if (!finite(n)) continue;
    // A noise floor of 0 is protobuf for "not measured".
    if (key === "noiseFloor" ? n < -200 || n >= 0 : n < 0 || n > 0xffffffff) continue;
    out[key] = key === "channelUtilization" || key === "airUtilTx" ? Math.round(n * 100) / 100 : n;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * PacketMetadata<Telemetry> (B-48). Device metrics from any node update that
 * node's entry, and so do the readings of a weather sensor; LocalStats are accepted only from this gateway's own radio,
 * which sends them to the connected client (never over the air).
 */
export function recordTelemetry(
  accountId: string,
  packet: unknown,
  nowSeconds?: number,
  /** The packet came from the radio's node database (isReplayedNodeState). */
  replayed = false,
): void {
  if (!packet || typeof packet !== "object") return;
  const p = packet as { from?: unknown; data?: { variant?: { case?: unknown; value?: unknown } } };
  if (!validNodeNum(p.from)) return;
  const variant = p.data?.variant;
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  if (variant?.case === "deviceMetrics") {
    const metrics = decodeDeviceMetrics(variant.value);
    if (!metrics) return;
    const state = upsert(accountId, p.from);
    if (!state) return;
    // Same rule as in recordNodeInfo: stored metrics have no time of their own
    // and never replace a live sample.
    if (replayed && state.deviceMetrics?.at !== undefined) return;
    state.deviceMetrics = replayed ? metrics : { ...metrics, at: now };
    markChanged(accountId);
    return;
  }
  if (variant?.case === "environmentMetrics") {
    // A reading always carries its receive time, and a replayed one has none.
    if (replayed) return;
    const environment = decodeEnvironment(variant.value);
    if (!environment) return;
    const state = upsert(accountId, p.from);
    if (!state) return;
    state.environment = { ...environment, at: now };
    markChanged(accountId);
    return;
  }
  if (variant?.case === "localStats") {
    if (p.from !== selfNums.get(accountId)) return;
    const stats = decodeLocalStats(variant.value);
    if (!stats) return;
    const state = upsert(accountId, p.from);
    if (!state) return;
    state.localStats = { ...stats, at: now };
    markChanged(accountId);
  }
}

/** PacketMetadata<User>. rxTime is ignored: on replay it is "now". */
export function recordUser(accountId: string, packet: unknown): void {
  if (!packet || typeof packet !== "object") return;
  const p = packet as Record<string, unknown>;
  if (!validNodeNum(p.from)) return;
  const state = upsert(accountId, p.from);
  if (!state) return;
  applyUser(state, p.data);
  observeAdvertKey(accountId, p.from, p.data, "user-packet");
  markChanged(accountId);
}

/** Config.PositionConfig: whether the own radio uses its GPS. */
export function recordPositionConfig(accountId: string, value: unknown): void {
  if (!value || typeof value !== "object") return;
  const config = value as { gpsMode?: unknown; fixedPosition?: unknown };
  const mode = config.fixedPosition === true ? "fixed" : ({ 0: "off", 1: "on", 2: "none" } as const)[config.gpsMode as 0 | 1 | 2];
  if (!mode || gpsModes.get(accountId) === mode) return;
  gpsModes.set(accountId, mode);
  markChanged(accountId);
}

/** Satellites, precision and movement in a Position protobuf. Zero satellites means "not told". */
function decodeGps(position: unknown): Omit<MeshtasticOwnGps, "mode" | "at"> {
  const p = position as { satsInView?: unknown; PDOP?: unknown; groundSpeed?: unknown; groundTrack?: unknown };
  const out: Omit<MeshtasticOwnGps, "mode" | "at"> = {};
  if (finite(p.satsInView) && p.satsInView > 0 && p.satsInView < 100) out.satellites = p.satsInView;
  if (finite(p.PDOP) && p.PDOP > 0 && p.PDOP <= 10_000) out.pdop = p.PDOP / 100;
  if (finite(p.groundSpeed) && p.groundSpeed >= 0 && p.groundSpeed <= 5_000) out.speedKmh = p.groundSpeed;
  if (finite(p.groundTrack) && p.groundTrack >= 0 && p.groundTrack <= 36_000_000) out.courseDeg = Math.round(p.groundTrack / 1e5) % 360;
  return out;
}

/**
 * PacketMetadata<Position>. rxTime is ignored: on replay it is "now".
 * The own radio hands the gateway a copy of each position it sends to the
 * mesh; only there it tells satellites and movement. Nothing asks for one.
 */
export function recordPosition(accountId: string, packet: unknown, nowSeconds?: number, replayed = false): void {
  if (!packet || typeof packet !== "object") return;
  const p = packet as Record<string, unknown>;
  if (!validNodeNum(p.from)) return;
  if (!decodePosition(p.data)) return; // no node entry just for an empty position
  const state = upsert(accountId, p.from);
  if (!state) return;
  if (!applyPosition(state, p.data)) return;
  if (!replayed && p.from === selfNums.get(accountId)) {
    state.gps = { ...decodeGps(p.data), at: nowSeconds ?? Math.floor(Date.now() / 1000) };
  }
  markChanged(accountId);
}

/**
 * True for a packet firmware 2.8 builds from its node database. After the
 * config download it sends the stored position, telemetry and status of every
 * node as an ordinary broadcast (PhoneAPI::makeReplay*Packet), marked as heard
 * over LoRa. Only the RSSI is missing, which a packet that really came over
 * LoRa always has. rx_time is when the node was last heard, or absent when the
 * radio has no clock.
 */
export function isReplayedNodeState(packet: unknown): boolean {
  if (!packet || typeof packet !== "object") return false;
  const p = packet as { to?: unknown; rxRssi?: unknown };
  return p.to === 0xffffffff && !p.rxRssi && readIsLoraPacket(packet);
}

/**
 * Raw MeshPacket. The only source of fresh "heard" evidence between connects.
 */
export function recordMeshPacket(accountId: string, packet: unknown, nowSeconds?: number): void {
  if (!packet || typeof packet !== "object") return;
  const p = packet as Record<string, unknown>;
  if (!validNodeNum(p.from)) return;
  const state = upsert(accountId, p.from);
  if (!state) return;
  const now = nowSeconds ?? Math.floor(Date.now() / 1000);
  // A replayed packet without a receive time says nothing about when the node
  // was heard; a live one was heard just now.
  const unknownTime = isReplayedNodeState(packet) ? 0 : now;
  const rx = finite(p.rxTime) && p.rxTime > 0 ? p.rxTime : unknownTime;
  // A node clock far in the future must not pin the entry as "heard forever".
  const heard = Math.min(rx, now + 300);
  if (heard > state.lastHeard) state.lastHeard = heard;
  if (finite(p.rxSnr) && p.rxSnr !== 0) state.snr = p.rxSnr;
  if (finite(p.hopStart) && finite(p.hopLimit) && p.hopStart > 0 && p.hopStart >= p.hopLimit) {
    state.hopsAway = p.hopStart - p.hopLimit;
  }
  if (typeof p.viaMqtt === "boolean") state.viaMqtt = p.viaMqtt;
  markChanged(accountId);
}

/** Remember which node number is this gateway's own radio. */
export function setNodeBookSelf(accountId: string, num: number | null | undefined): void {
  if (!validNodeNum(num)) {
    return;
  }
  selfNums.set(accountId, num);
  const book = bookFor(accountId);
  if (!book.has(num)) {
    // The gateway's own NodeInfo record arrives via the ordinary replay path
    // and never "hears" itself, so its lastHeard stays 0 — the prime LRU
    // victim if a cap-triggered eviction fires before onMyNodeInfo registers
    // it as self. Resurrect a minimal protected entry so "never evicts self"
    // holds regardless of event order; the next NodeInfo replay refills
    // names/role/position. (PR #16 review, finding 1.)
    if (book.size >= NODE_BOOK_MAX_NODES) {
      evictOldestNonSelf(book, accountId);
    }
    // Restore rich data if this num was evicted moments ago (the replay race);
    // otherwise a minimal entry — the next reconnect replay refills the rest.
    const tombstones = recentEvictions.get(accountId) ?? [];
    const tombstoneIdx = tombstones.findIndex((t) => t.num === num);
    const tombstone = tombstoneIdx >= 0 ? tombstones.splice(tombstoneIdx, 1)[0] : undefined;
    book.set(num, tombstone ? { ...tombstone.state } : {
      num,
      longName: "",
      shortName: "",
      role: null,
      hwModel: null,
      lastHeard: 0,
      viaMqtt: false,
    });
  }
  markChanged(accountId);
}

// ---------------------------------------------------------------------------
// Key book core (issue #7)
// ---------------------------------------------------------------------------

function pinsFor(accountId: string): Map<number, KeyPin> {
  let pins = keyPins.get(accountId);
  if (!pins) {
    pins = new Map();
    keyPins.set(accountId, pins);
  }
  if (!keyPinsLoaded.has(accountId)) {
    keyPinsLoaded.add(accountId);
    const file = readKeyBookFile(accountId);
    for (const pin of file.pins) {
      if (!pins.has(pin.num)) {
        pins.set(pin.num, pin);
      }
    }
    const tombstones = new Map<number, KeyTombstone>();
    for (const tombstone of file.evicted) {
      tombstones.set(tombstone.num, tombstone);
    }
    keyTombstones.set(accountId, tombstones);
    const markers = new Map<number, number>();
    for (const marker of file.repins) {
      markers.set(marker.num, marker.lastRepinAt);
    }
    keyRepinMarkers.set(accountId, markers);
  }
  return pins;
}

/** Eviction tombstones for an account (ensures the key book is loaded first). */
function tombstonesFor(accountId: string): Map<number, KeyTombstone> {
  pinsFor(accountId);
  let tombstones = keyTombstones.get(accountId);
  if (!tombstones) {
    tombstones = new Map();
    keyTombstones.set(accountId, tombstones);
  }
  return tombstones;
}

/** Operator re-pin markers (epoch seconds) for an account. */
function repinMarkersFor(accountId: string): Map<number, number> {
  pinsFor(accountId);
  let markers = keyRepinMarkers.get(accountId);
  if (!markers) {
    markers = new Map();
    keyRepinMarkers.set(accountId, markers);
  }
  return markers;
}

function recordTombstone(
  accountId: string,
  num: number,
  publicKey: string,
  keyFp: string,
): void {
  const tombstones = tombstonesFor(accountId);
  tombstones.delete(num);
  tombstones.set(num, {
    num,
    key: publicKey,
    keyFp,
    evictedAt: Math.floor(Date.now() / 1000),
  });
  while (tombstones.size > KEY_TOMBSTONE_MAX) {
    const oldest = tombstones.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    tombstones.delete(oldest);
  }
}

/** Last operator re-pin time for a node (epoch seconds), when recorded. */
export function getRepinMarker(accountId: string, num: number): number | undefined {
  return repinMarkersFor(accountId).get(num);
}

/** Record that the operator re-pinned a node (idempotency marker, persisted). */
export function setRepinMarker(accountId: string, num: number, atSeconds: number): void {
  if (!validNodeNum(num) || !finite(atSeconds)) {
    return;
  }
  repinMarkersFor(accountId).set(num, atSeconds);
  markChanged(accountId);
}

/**
 * Drop re-pin markers whose node is no longer listed in pkiRepin, so removing
 * the entry and later re-adding it re-arms a second legitimate rotation.
 * Returns how many markers were removed.
 */
export function pruneRepinMarkers(accountId: string, keepNums: Set<number>): number {
  const markers = repinMarkersFor(accountId);
  let removed = 0;
  for (const num of [...markers.keys()]) {
    if (!keepNums.has(num)) {
      markers.delete(num);
      removed += 1;
    }
  }
  if (removed > 0) {
    markChanged(accountId);
  }
  return removed;
}

/** Eviction tombstone for a node, when one exists (surfaced for tests/tools). */
export function getKeyTombstone(
  accountId: string,
  num: number,
): { key?: string; keyFp: string; evictedAt: number } | null {
  const tombstone = tombstonesFor(accountId).get(num);
  return tombstone
    ? {
        ...(tombstone.key ? { key: tombstone.key } : {}),
        keyFp: tombstone.keyFp,
        evictedAt: tombstone.evictedAt,
      }
    : null;
}

/**
 * True when the keybook anchors this node number — a pin OR an eviction
 * tombstone (identity gate rule 6, issue #33). Read-only.
 */
export function hasKeyAnchor(accountId: string, num: number): boolean {
  if (!validNodeNum(num)) {
    return false;
  }
  return pinsFor(accountId).has(num) || tombstonesFor(accountId).has(num);
}

function emitKeyEvent(line: string): void {
  try {
    keyEventSink?.(line);
  } catch {
    // a broken sink must never break inbound handling
  }
}

export function formatKeyMismatchLine(m: MeshtasticKeyMismatch): string {
  return (
    `[${m.accountId}] pki key mismatch for ${m.nodeId}: observed fp=${m.observedKeyFp} ` +
    `conflicts with pinned fp=${m.pinnedKeyFp} (source: ${m.source}) — keeping first-seen pin; ` +
    `re-pin via channels.meshtastic.pkiRepin after a legitimate rotation`
  );
}

function recordMismatch(m: MeshtasticKeyMismatch): void {
  const triple = `${m.nodeNum}:${m.observedKeyFp}:${m.pinnedKeyFp}`;
  if (lastMismatchTriple.get(m.accountId) === triple) {
    // Same conflict seen again — the grade still degrades per message, but the
    // operator log is not re-spammed with the identical record.
    return;
  }
  lastMismatchTriple.set(m.accountId, triple);
  const list = keyMismatches.get(m.accountId) ?? [];
  list.push(m);
  if (list.length > KEY_MISMATCH_MAX_RECORDS) {
    list.shift();
  }
  keyMismatches.set(m.accountId, list);
  emitKeyEvent(formatKeyMismatchLine(m));
}

/** Recent structured key-mismatch records (bounded ring; newest last). */
export function recentKeyMismatches(accountId: string): MeshtasticKeyMismatch[] {
  return [...(keyMismatches.get(accountId) ?? [])];
}

/**
 * Distinct-line sink for key events (mismatches, pin evictions). The monitor
 * installs a console.log-backed sink so the lines reach the Gateway log; full
 * keys are never included, fingerprints only.
 */
export function setKeyEventSink(sink: ((line: string) => void) | null): void {
  keyEventSink = sink;
}

/**
 * A full pin store evicts one pin per new sender. One log line each would let
 * a flood of made-up senders fill the Gateway log, so after the first line in
 * a window the rest are counted and reported with the next line.
 */
export const EVICTION_LOG_INTERVAL_MS = 10 * 60 * 1000;
const evictionLog = new Map<string, { at: number; suppressed: number }>();

function logPinEviction(accountId: string, num: number): void {
  const now = Date.now();
  const last = evictionLog.get(accountId);
  if (last && now >= last.at && now - last.at < EVICTION_LOG_INTERVAL_MS) {
    last.suppressed += 1;
    return;
  }
  evictionLog.set(accountId, { at: now, suppressed: 0 });
  emitKeyEvent(
    `[${accountId}] pki pin store full — evicted pin for ${formatMeshtasticNodeId(num)} ` +
      `(least recently seen); the same key re-verifies on return, a different key stays ` +
      `unverified until an operator re-pin (pkiRepin)` +
      (last?.suppressed ? `; ${last.suppressed} more evictions since the last line` : ""),
  );
}

function evictPinIfNeeded(accountId: string, pins: Map<number, KeyPin>): boolean {
  if (pins.size < KEY_BOOK_MAX_PINS) {
    return true;
  }
  let candidate: KeyPin | null = null;
  for (const pin of pins.values()) {
    if (pin.manuallyVerified) {
      continue;
    }
    if (!candidate || pin.lastSeenAt < candidate.lastSeenAt) {
      candidate = pin;
    }
  }
  if (!candidate) {
    // Every pin is manually verified. Verified pins are the operator's trusted
    // anchors and are NEVER evicted (the documented guarantee), so a new key
    // simply cannot be pinned while the store is saturated this way.
    if (!saturationLogged.has(accountId)) {
      saturationLogged.add(accountId);
      emitKeyEvent(
        `[${accountId}] pki pin store full of manually verified pins — new keys are NOT ` +
          `pinned (verified pins are never evicted); they grade as first contact`,
      );
    }
    return false;
  }
  pins.delete(candidate.num);
  const bytes = base64ToKeyBytes(candidate.publicKey);
  recordTombstone(
    accountId,
    candidate.num,
    candidate.publicKey,
    bytes ? meshtasticKeyFingerprint(bytes) : "unknown",
  );
  logPinEviction(accountId, candidate.num);
  return true;
}

/**
 * First-seen pinning for observed node keys. Returns the continuity verdict
 * for THIS observation; the stored pin is never overwritten by a conflict.
 * Invalid node numbers and non-32-byte keys are ignored (null).
 */
export function observeNodeKey(
  accountId: string,
  num: number,
  publicKey: string,
  source: NodeKeySource,
): NodeKeyObservation | null {
  const observation = observeNodeKeyAgainstPin(accountId, num, publicKey, source);
  if (observation) {
    if (observation.status === "mismatch") {
      markSignedSuspect(accountId, num);
    } else if (source === "nodeinfo") {
      // A clean NodeInfo replay from the node database clears the suspicion.
      signedSuspect.get(accountId)?.delete(num);
    }
    if (NODE_DB_KEY_SOURCES.has(source)) {
      rememberObservedKey(accountId, num, {
        key: publicKey,
        status: observation.status,
        crc32Anomaly: observation.crc32Anomaly,
      });
    }
  }
  return observation;
}

function observeNodeKeyAgainstPin(
  accountId: string,
  num: number,
  publicKey: string,
  source: NodeKeySource,
): NodeKeyObservation | null {
  if (!validNodeNum(num)) {
    return null;
  }
  const keyBytes = base64ToKeyBytes(publicKey);
  if (!keyBytes) {
    return null;
  }
  const pins = pinsFor(accountId);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const keyFp = meshtasticKeyFingerprint(keyBytes);
  const crc32Anomaly = crc32ForNodeKey(keyBytes) !== num >>> 0;

  const existing = pins.get(num);
  if (!existing) {
    const tombstone = tombstonesFor(accountId).get(num);
    if (tombstone) {
      // Compare FULL key bytes when the tombstone carries them (all new
      // evictions do). Fingerprint equality alone is not identity: an attacker
      // who knows the victim's key could grind a 2^48 colliding key and be
      // granted silent continuity. fp comparison remains only for legacy
      // tombstones written before the full-key field existed.
      const sameKey = tombstone.key ? tombstone.key === publicKey : tombstone.keyFp === keyFp;
      if (sameKey) {
        // The same key the evicted pin held: restore continuity instead of
        // reopening first-seen. Legitimate eviction + return keeps working.
        if (!evictPinIfNeeded(accountId, pins)) {
          return { status: "saturated", keyFp, crc32Anomaly };
        }
        pins.set(num, {
          num,
          publicKey,
          firstSeenAt: nowSeconds,
          lastSeenAt: nowSeconds,
          manuallyVerified: false,
        });
        tombstonesFor(accountId).delete(num);
        markChanged(accountId);
        return { status: "match", keyFp, crc32Anomaly };
      }
      // A DIFFERENT key under a number whose pin was evicted: possible pin
      // flood. Never a fresh first-seen pin — the operator must re-pin.
      recordMismatch({
        accountId,
        nodeNum: num,
        nodeId: formatMeshtasticNodeId(num),
        pinnedKeyFp: tombstone.keyFp,
        observedKeyFp: keyFp,
        source,
        at: Date.now(),
      });
      return { status: "mismatch", keyFp, pinnedKeyFp: tombstone.keyFp, crc32Anomaly };
    }
    if (!evictPinIfNeeded(accountId, pins)) {
      // Store saturated with manually verified pins: no room, and verified
      // pins are never evicted. Surface first-contact grade, write no pin.
      return { status: "saturated", keyFp, crc32Anomaly };
    }
    pins.set(num, {
      num,
      publicKey,
      firstSeenAt: nowSeconds,
      lastSeenAt: nowSeconds,
      manuallyVerified: false,
    });
    markChanged(accountId);
    return { status: "pinned", keyFp, crc32Anomaly };
  }
  if (existing.publicKey === publicKey) {
    // Refresh lastSeenAt coarsely — a precision finer than 5 min is not worth
    // a file write on every packet.
    if (nowSeconds - existing.lastSeenAt > 300) {
      existing.lastSeenAt = nowSeconds;
      markChanged(accountId);
    }
    return { status: "match", keyFp, crc32Anomaly };
  }
  const pinnedBytes = base64ToKeyBytes(existing.publicKey);
  const pinnedKeyFp = pinnedBytes ? meshtasticKeyFingerprint(pinnedBytes) : "unknown";
  recordMismatch({
    accountId,
    nodeNum: num,
    nodeId: formatMeshtasticNodeId(num),
    pinnedKeyFp,
    observedKeyFp: keyFp,
    source,
    at: Date.now(),
  });
  return { status: "mismatch", keyFp, pinnedKeyFp, crc32Anomaly };
}

/** Extract and pin User.public_key from a NodeInfo/User advert. */
function observeAdvertKey(
  accountId: string,
  num: number,
  user: unknown,
  source: NodeKeySource,
): void {
  if (!user || typeof user !== "object") {
    return;
  }
  const b64 = meshtasticKeyBytesToBase64((user as Record<string, unknown>).publicKey);
  if (b64) {
    observeNodeKey(accountId, num, b64, source);
  }
  // Note: User.is_key_manually_verified (field 12) does not exist in the
  // pinned @meshtastic/core 2.6.7 schema, so operator verification is set via
  // the pkiManuallyVerified config list instead of read from adverts.
}

/**
 * Operator re-pin (rotation remediation): clear the stored pin so the node's
 * next observed key re-pins. Returns the cleared pin's fingerprint, or null
 * when no pin existed. Deliberate, explicit, and logged by the caller.
 */
export function clearNodeKeyPin(accountId: string, num: number): string | null {
  if (!validNodeNum(num)) {
    return null;
  }
  const pins = pinsFor(accountId);
  const existing = pins.get(num);
  const tombstone = tombstonesFor(accountId).get(num);
  if (!existing && !tombstone) {
    return null;
  }
  if (existing) {
    pins.delete(num);
  }
  if (tombstone) {
    // A re-pin must also clear the eviction tombstone, or the next observation
    // would keep grading mismatch forever.
    tombstonesFor(accountId).delete(num);
  }
  lastMismatchTriple.delete(accountId);
  markChanged(accountId);
  const bytes = existing ? base64ToKeyBytes(existing.publicKey) : null;
  return existing ? (bytes ? meshtasticKeyFingerprint(bytes) : "unknown") : null;
}

/** Operator manual verification: mark the pinned key as out-of-band confirmed. */
export function markNodeKeyManuallyVerified(accountId: string, num: number): boolean {
  if (!validNodeNum(num)) {
    return false;
  }
  const pins = pinsFor(accountId);
  const existing = pins.get(num);
  if (!existing || existing.manuallyVerified) {
    return false;
  }
  existing.manuallyVerified = true;
  markChanged(accountId);
  return true;
}

/** Current pin for a node, when one exists (surfaced for tests/tools). */
export function getNodeKeyPin(
  accountId: string,
  num: number,
): { publicKey: string; firstSeenAt: number; manuallyVerified: boolean } | null {
  const pin = pinsFor(accountId).get(num);
  if (!pin) {
    return null;
  }
  return {
    publicKey: pin.publicKey,
    firstSeenAt: pin.firstSeenAt,
    manuallyVerified: pin.manuallyVerified,
  };
}

/**
 * Map a key observation to the envelope sender-identity annotation. The
 * mismatch grade NEVER verifies; first-seen pins verify with an explicit
 * TOFU detail so consumers can tell continuity apart from first contact.
 */
export function senderIdentityFromObservation(obs: NodeKeyObservation): MeshtasticSenderIdentity {
  const crcNote = obs.crc32Anomaly
    ? "node number is not the key's crc32 (pre-2.8 node or anomaly)"
    : undefined;
  if (obs.status === "mismatch") {
    return {
      grade: "mismatch",
      keyFp: obs.keyFp,
      // Policy-neutral: the admission outcome (admit-unverified vs drop) is
      // decided by pkiMismatch in the inbound path, not here.
      detail: `key changed (pinned fp=${obs.pinnedKeyFp ?? "unknown"})`,
    };
  }
  if (obs.status === "saturated") {
    return {
      grade: "pki-verified",
      keyFp: obs.keyFp,
      firstContact: true,
      detail: crcNote
        ? `key store saturated with manually verified pins — key not pinned; no continuity; ${crcNote}`
        : "key store saturated with manually verified pins — key not pinned; no continuity",
    };
  }
  if (obs.status === "pinned") {
    return {
      grade: "pki-verified",
      keyFp: obs.keyFp,
      // Explicit first-contact marker: consumers that gate consequential work
      // must be able to distinguish a pin that won a first-contact race from
      // one with established continuity, without parsing `detail`.
      firstContact: true,
      detail: crcNote ? `first-seen pin (TOFU); ${crcNote}` : "first-seen pin (TOFU)",
    };
  }
  return { grade: "pki-verified", keyFp: obs.keyFp, ...(crcNote ? { detail: crcNote } : {}) };
}

/**
 * Grade a packet the attached node marked XEdDSA-signed (#90, firmware 2.8+).
 *
 * Defined like pki-verified: the node's claim, plus key continuity from the
 * keybook. The node verified the signature with the key its node database
 * holds for the sender; the plugin checks that the key the node database
 * last reported (connect replay or PKI provenance, never mesh adverts) is
 * the pinned one. Without that evidence the packet keeps psk-grade. A key
 * that conflicts with the pin (or an eviction tombstone), a missing pin
 * (saturated store, re-pin), and any mismatch seen for the sender since its
 * last clean database replay all keep psk-grade. Reads the keybook, never
 * writes it.
 *
 * Annotation only: the identity gate grants nothing for this grade.
 */
export function senderIdentityFromSignedClaim(
  accountId: string,
  num: number,
): MeshtasticSenderIdentity {
  if (!validNodeNum(num)) {
    return { grade: "psk-grade" };
  }
  if (signedSuspectOverflow.has(accountId)) {
    return {
      grade: "psk-grade",
      detail: "signature not shown: too many senders with conflicting keys since the Gateway started",
    };
  }
  if (signedSuspect.get(accountId)?.has(num)) {
    return {
      grade: "psk-grade",
      detail:
        "signature not shown: a key conflicting with the pin was seen for the sender since the node's last database replay",
    };
  }
  const observed = observedKeys.get(accountId)?.get(num);
  const observedBytes = observed ? base64ToKeyBytes(observed.key) : null;
  if (!observed || !observedBytes) {
    return {
      grade: "psk-grade",
      detail: "node reports a signature, but no key for the sender is known here (no continuity)",
    };
  }
  const keyFp = meshtasticKeyFingerprint(observedBytes);
  const keySha256 = createHash("sha256").update(observedBytes).digest("hex");
  const crcNote = observed.crc32Anomaly
    ? "node number is not the key's crc32 (pre-2.8 node or anomaly)"
    : undefined;
  const pin = pinsFor(accountId).get(num);
  if (pin) {
    if (pin.publicKey !== observed.key) {
      const pinnedBytes = base64ToKeyBytes(pin.publicKey);
      return {
        grade: "psk-grade",
        keyFp,
        detail: `signature not shown: the node's key for the sender conflicts with the pin (pinned fp=${pinnedBytes ? meshtasticKeyFingerprint(pinnedBytes) : "unknown"})`,
      };
    }
    // Option 2 of the #90 review: no key fingerprint and no firstContact on
    // "signed". The packet does not say which key the node verified with,
    // and the plugin learns the node's key only at connect and from PKI
    // packets, so a key the node switched to in between could be shown with
    // the old pin's fingerprint. Without the fingerprint the label claims
    // only what the node verified. keySha256 stays internal for the replay
    // re-check and never reaches the agent context.
    return {
      grade: "signed",
      keySha256,
      detail: crcNote
        ? `node-verified signature; key continuity not claimed; ${crcNote}`
        : "node-verified signature; key continuity not claimed",
    };
  }
  const tombstone = tombstonesFor(accountId).get(num);
  if (tombstone) {
    // Same key as the evicted pin would have restored the pin on sighting,
    // so a tombstone without a pin means the node holds a different key.
    return {
      grade: "psk-grade",
      keyFp,
      detail: `signature not shown: the node's key for the sender conflicts with an evicted pin (fp=${tombstone.keyFp})`,
    };
  }
  // No pin and no tombstone (key store saturated, or right after an operator
  // re-pin): no continuity, so never signed.
  return {
    grade: "psk-grade",
    keyFp,
    detail: "node reports a signature, but the sender has no pinned key (no continuity)",
  };
}

/**
 * Replay check for a stored signed annotation (#90): the key that vouched
 * for it must still be the pinned key. Returns the annotation unchanged when
 * it still holds, a psk-grade annotation otherwise. Display only.
 */
export function revalidateSignedIdentity(
  accountId: string,
  num: number,
  identity: MeshtasticSenderIdentity,
): MeshtasticSenderIdentity {
  if (identity.grade !== "signed") {
    return identity;
  }
  if (signedSuspectOverflow.has(accountId)) {
    return {
      grade: "psk-grade",
      ...(identity.keyFp ? { keyFp: identity.keyFp } : {}),
      detail: "too many senders with conflicting keys on this account",
    };
  }
  const pin = validNodeNum(num) ? pinsFor(accountId).get(num) : undefined;
  const pinBytes = pin ? base64ToKeyBytes(pin.publicKey) : null;
  const pinDigest = pinBytes ? createHash("sha256").update(pinBytes).digest("hex") : undefined;
  if (pinDigest && identity.keySha256 && pinDigest === identity.keySha256) {
    return identity;
  }
  return {
    grade: "psk-grade",
    ...(identity.keyFp ? { keyFp: identity.keyFp } : {}),
    detail: "stored signature no longer matches the pinned key",
  };
}

// ---------------------------------------------------------------------------
// Snapshot + persistence
// ---------------------------------------------------------------------------

export function buildNodeBook(accountId: string): MeshtasticNodeBookFile {
  const self = selfNums.get(accountId);
  const nodes: MeshtasticNodeRecord[] = [];
  for (const state of bookFor(accountId).values()) {
    const id = formatMeshtasticNodeId(state.num);
    const record: MeshtasticNodeRecord = {
      id,
      num: state.num,
      name: state.longName || state.shortName || id,
      shortName: state.shortName,
      role: state.role,
      hwModel: state.hwModel,
      self: state.num === self,
      lastHeard: state.lastHeard,
      viaMqtt: state.viaMqtt,
    };
    if (state.lat !== undefined && state.lon !== undefined) {
      record.lat = state.lat;
      record.lon = state.lon;
      if (state.altitude !== undefined) record.altitude = state.altitude;
      if (state.positionTime !== undefined) record.positionTime = state.positionTime;
      if (state.precisionBits !== undefined) record.precisionBits = state.precisionBits;
    }
    if (state.snr !== undefined) record.snr = state.snr;
    if (state.hopsAway !== undefined) record.hopsAway = state.hopsAway;
    if (state.deviceMetrics) record.deviceMetrics = { ...state.deviceMetrics };
    if (state.environment) record.environment = { ...state.environment };
    if (state.localStats && state.num === self) record.localStats = { ...state.localStats };
    const mode = gpsModes.get(accountId);
    if (state.num === self && (mode || state.gps)) record.gps = { ...(mode ? { mode } : {}), ...state.gps };
    // Key pins live in their own store (they must survive name-book
    // eviction); surface them onto the record for the operator-facing file.
    const pin = pinsFor(accountId).get(state.num);
    if (pin) {
      record.publicKey = pin.publicKey;
      record.keyFirstSeenAt = pin.firstSeenAt;
      if (pin.manuallyVerified) {
        record.keyManuallyVerified = true;
      }
    }
    nodes.push(record);
  }
  nodes.sort((a, b) => Number(b.self) - Number(a.self) || b.lastHeard - a.lastHeard || a.num - b.num);
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    accountId,
    selfId: self !== undefined ? formatMeshtasticNodeId(self) : null,
    totalNodes: nodes.length,
    withPosition: nodes.filter((n) => n.lat !== undefined).length,
    nodes,
  };
}

export function nodeBookPath(accountId: string): string {
  if (testPath) {
    return testPath;
  }
  const base = `${pluginStateDir()}/meshtastic-nodes`;
  return accountId && accountId !== "default" ? `${base}.${accountId}.json` : `${base}.json`;
}

export function keyBookPath(accountId: string): string {
  if (keyTestPath) {
    return keyTestPath;
  }
  const base = `${pluginStateDir()}/meshtastic-keys`;
  return accountId && accountId !== "default" ? `${base}.${accountId}.json` : `${base}.json`;
}

export function writeNodeBook(accountId: string): void {
  const path = nodeBookPath(accountId);
  const tmp = `${path}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // 0600: the file holds other people's positions.
  writeFileSync(tmp, `${JSON.stringify(buildNodeBook(accountId), null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function writeKeyBook(accountId: string): void {
  const path = keyBookPath(accountId);
  const tmp = `${path}.tmp`;
  const pins = [...pinsFor(accountId).values()]
    .sort((a, b) => a.num - b.num)
    .map((pin) => ({
      num: pin.num,
      publicKey: pin.publicKey,
      firstSeenAt: pin.firstSeenAt,
      lastSeenAt: pin.lastSeenAt,
      manuallyVerified: pin.manuallyVerified,
    }));
  const file: MeshtasticKeyBookFile = {
    version: 2,
    generatedAt: new Date().toISOString(),
    accountId,
    pins,
    evicted: [...tombstonesFor(accountId).values()]
      .sort((a, b) => a.num - b.num)
      .map((t) => ({
        num: t.num,
        ...(t.key ? { key: t.key } : {}),
        keyFp: t.keyFp,
        evictedAt: t.evictedAt,
      })),
    repins: [...repinMarkersFor(accountId).entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([num, lastRepinAt]) => ({ num, lastRepinAt })),
  };
  // 0700: the key book is the trust anchor for sender identity.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // 0600: public keys are not secrets, but this file is the trust anchor for
  // sender identity — it must not be casually rewritable.
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Load and validate the key book from disk; corrupt files/entries yield
 * nothing. Version 1 files (pins only) load with empty tombstones/repins.
 */
function readKeyBookFile(accountId: string): {
  pins: KeyPin[];
  evicted: KeyTombstone[];
  repins: Array<{ num: number; lastRepinAt: number }>;
} {
  const empty = { pins: [], evicted: [], repins: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(keyBookPath(accountId), "utf8"));
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object") {
    return empty;
  }
  const doc = parsed as Record<string, unknown>;
  const pins: KeyPin[] = [];
  if (Array.isArray(doc.pins)) {
    for (const entry of doc.pins) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (!validNodeNum(e.num)) continue;
      const keyBytes = typeof e.publicKey === "string" ? base64ToKeyBytes(e.publicKey) : null;
      if (!keyBytes) continue;
      pins.push({
        num: e.num,
        publicKey: e.publicKey as string,
        firstSeenAt: finite(e.firstSeenAt) && e.firstSeenAt > 0 ? e.firstSeenAt : 0,
        lastSeenAt: finite(e.lastSeenAt) && e.lastSeenAt > 0 ? e.lastSeenAt : 0,
        manuallyVerified: e.manuallyVerified === true,
      });
    }
  }
  const evicted: KeyTombstone[] = [];
  if (Array.isArray(doc.evicted)) {
    for (const entry of doc.evicted) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (!validNodeNum(e.num) || typeof e.keyFp !== "string" || !e.keyFp) continue;
      const keyB64 =
        typeof e.key === "string" && base64ToKeyBytes(e.key) ? (e.key as string) : undefined;
      evicted.push({
        num: e.num,
        ...(keyB64 ? { key: keyB64 } : {}),
        keyFp: e.keyFp,
        evictedAt: finite(e.evictedAt) ? e.evictedAt : 0,
      });
      if (evicted.length >= KEY_TOMBSTONE_MAX) break;
    }
  }
  const repins: Array<{ num: number; lastRepinAt: number }> = [];
  if (Array.isArray(doc.repins)) {
    for (const entry of doc.repins) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (!validNodeNum(e.num) || !finite(e.lastRepinAt)) continue;
      repins.push({ num: e.num, lastRepinAt: e.lastRepinAt });
    }
  }
  return { pins, evicted, repins };
}

export function readNodeBook(accountId: string): MeshtasticNodeBookFile | undefined {
  try {
    return JSON.parse(readFileSync(nodeBookPath(accountId), "utf8")) as MeshtasticNodeBookFile;
  } catch {
    return undefined;
  }
}

/** Write every account with pending changes now. Safe to call anytime. */
export function flushNodeBookWrites(): void {
  if (throttleTimer) {
    clearTimeout(throttleTimer);
    throttleTimer = null;
  }
  for (const accountId of pending) {
    try {
      expireNodeBook(accountId);
    } catch {
      // best-effort: expiry must never block the write
    }
    try {
      writeNodeBook(accountId);
    } catch {
      // best-effort: a failed write must not break other accounts or the channel
    }
    try {
      writeKeyBook(accountId);
    } catch {
      // best-effort: same rule — persistence must never take the channel down
    }
  }
  pending.clear();
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

type Subscribable = { subscribe?: (fn: (payload: never) => void) => (() => void) | void };

/**
 * Subscribe the node book to a device's events. Subscribes only to events the
 * device actually exposes, so a library rename or a test double without them
 * degrades to "no node book" instead of a crash. Returns unsubscribe callbacks.
 */
export function subscribeNodeBook(
  accountId: string,
  events: Record<string, unknown>,
): Array<() => void> {
  const unsubscribers: Array<() => void> = [];
  const hook = (name: string, handler: (payload: unknown) => void) => {
    const event = events[name] as Subscribable | undefined;
    if (typeof event?.subscribe !== "function") {
      return;
    }
    const unsubscribe = event.subscribe((payload: never) => {
      try {
        handler(payload);
      } catch {
        // the node book must never break inbound message handling
      }
    });
    if (typeof unsubscribe === "function") {
      unsubscribers.push(unsubscribe);
    }
  };
  hook("onNodeInfoPacket", (p) => recordNodeInfo(accountId, p));
  hook("onUserPacket", (p) => recordUser(accountId, p));
  hook("onConfigPacket", (p) => {
    const variant = (p as { payloadVariant?: { case?: unknown; value?: unknown } } | undefined)?.payloadVariant;
    if (variant?.case === "position") recordPositionConfig(accountId, variant.value);
  });
  // The typed events for positions and telemetry have no transport fields. The library dispatches
  // the raw packet first, synchronously, so remember the last replayed one.
  let replayed: { from?: unknown; id?: unknown } | undefined;
  hook("onMeshPacket", (p) => {
    replayed = isReplayedNodeState(p) ? (p as { from?: unknown; id?: unknown }) : undefined;
    recordMeshPacket(accountId, p);
    const packet = p as { from?: unknown; viaMqtt?: unknown; payloadVariant?: unknown };
    // What the node sent itself, replayed from its memory or got over the internet did not reach it by radio.
    if (!replayed && validNodeNum(packet?.from) && packet.from !== selfNums.get(accountId) && packet.viaMqtt !== true) {
      countPacket(accountId, packetKindOf(packet.payloadVariant));
    }
  });
  const isReplay = (packet: unknown) => {
    const t = packet as { from?: unknown; id?: unknown } | undefined;
    return replayed !== undefined && t?.from === replayed.from && t?.id === replayed.id;
  };
  hook("onPositionPacket", (p) => recordPosition(accountId, p, undefined, isReplay(p)));
  hook("onTelemetryPacket", (p) => recordTelemetry(accountId, p, undefined, isReplay(p)));
  hook("onMyNodeInfo", (p) =>
    setNodeBookSelf(accountId, (p as { myNodeNum?: number } | undefined)?.myNodeNum),
  );
  return unsubscribers;
}

// ---------------------------------------------------------------------------
// Test hooks
// ---------------------------------------------------------------------------

/** @internal */
export function setNodeBookPathForTests(path: string | undefined): void {
  testPath = path;
}

/** @internal */
export function setKeyBookPathForTests(path: string | undefined): void {
  keyTestPath = path;
}

/** @internal */
export function setNodeBookThrottleMsForTests(ms: number): void {
  throttleMs = ms;
}

/** @internal Clears in-memory state; does not delete any file. */
export function resetNodeBookForTests(): void {
  books.clear();
  expiryDaysByAccount.clear();
  selfNums.clear();
  gpsModes.clear();
  recentEvictions.clear();
  keyPins.clear();
  keyTombstones.clear();
  keyRepinMarkers.clear();
  saturationLogged.clear();
  keyPinsLoaded.clear();
  keyMismatches.clear();
  lastMismatchTriple.clear();
  observedKeys.clear();
  signedSuspect.clear();
  signedSuspectOverflow.clear();
  evictionLog.clear();
  keyEventSink = null;
  keyTestPath = undefined;
  pending.clear();
  if (throttleTimer) {
    clearTimeout(throttleTimer);
    throttleTimer = null;
  }
  testPath = undefined;
  throttleMs = DEFAULT_THROTTLE_MS;
}
