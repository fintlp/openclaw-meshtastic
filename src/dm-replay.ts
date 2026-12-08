import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pluginStateDir } from "./state-dir.js";

/**
 * DM replay history (issue #93).
 *
 * The durability store dedupes on (sender, packet id) for 24 h only, and the
 * radio's own packet history is much shorter. A recorded PKI DM re-sent on
 * air after that window used to be accepted again with the original sender's
 * pki-verified identity. Meshtastic text DMs carry no sender timestamp, so
 * this module keeps a longer history of (from, packet id) for ADMITTED DMs and
 * the inbound path drops a repeat.
 *
 * Bounds and rules:
 *  - Entries live for 30 days, then expire.
 *  - At most 10 000 entries per account and 1 000 per sender.
 *  - When the account cap is reached, the oldest entry that is NOT a
 *    pki-verified DM with key continuity is evicted first. A forger without
 *    the sender's private key can only add entries of that lower tier, so a
 *    flood of DMs forged under other nodes' numbers cannot push out verified
 *    entries. Only when every entry is verified does the oldest verified
 *    entry go. Limit: under dmPolicy "open" a stranger is admitted, and many
 *    new nodes with their own keys earn the verified tier after their first
 *    DM, so such a flood can still age out older entries early. Under
 *    pairing or allowlist only approved senders are recorded at all.
 *  - The per-sender cap stops one chatty (or fake) node from filling the
 *    history on its own.
 *
 * Persistence: one JSON file per account in the plugin state dir
 * (meshtastic-dm-replay.json, named accounts meshtastic-dm-replay.<id>.json),
 * mode 0600, written atomically (temp file plus rename) on every record.
 * A missing or corrupt file starts an empty history with one log line.
 * Nothing here ever throws to the caller: a disk error keeps the in-memory
 * history working and logs a throttled line.
 */

export const DM_REPLAY_RETENTION_MS = 30 * 86_400_000;
export const DM_REPLAY_MAX_ENTRIES = 10_000;
export const DM_REPLAY_MAX_PER_SENDER = 1_000;

const FILE_VERSION = 1;
const ERROR_LOG_INTERVAL_MS = 60_000;

type Entry = { from: number; id: number; at: number; verified: boolean };

type AccountHistory = {
  entries: Map<string, Entry>; // insertion order = first-admission order
  perSender: Map<number, number>;
};

type FileShape = {
  version: number;
  accountId?: string;
  /** [from, packetId, firstAdmittedAtMs, verified 1|0] */
  entries: Array<[number, number, number, number]>;
};

const histories = new Map<string, AccountHistory>();
let testPath: string | undefined;
let memoryOnly = false;
const lastErrorLogAt = new Map<string, number>();
let limits = {
  retentionMs: DM_REPLAY_RETENTION_MS,
  maxEntries: DM_REPLAY_MAX_ENTRIES,
  maxPerSender: DM_REPLAY_MAX_PER_SENDER,
};

type Log = (line: string) => void;

export function dmReplayHistoryPath(accountId: string): string {
  if (testPath) {
    return testPath;
  }
  const base = `${pluginStateDir()}/meshtastic-dm-replay`;
  return accountId && accountId !== "default" ? `${base}.${accountId}.json` : `${base}.json`;
}

function keyOf(from: number, id: number): string {
  return `${from}:${id}`;
}

function validU32(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

/** Packet ids arrive as decimal strings on the inbound message. */
export function parseDmPacketId(messageId: string): number | undefined {
  if (!/^\d{1,10}$/.test(messageId)) {
    return undefined;
  }
  const id = Number(messageId);
  return validU32(id) ? id : undefined;
}

function logError(log: Log | undefined, kind: string, line: string): void {
  const now = Date.now();
  if (now - (lastErrorLogAt.get(kind) ?? 0) < ERROR_LOG_INTERVAL_MS) {
    return;
  }
  lastErrorLogAt.set(kind, now);
  try {
    log?.(line);
  } catch {
    /* a log sink must never break inbound handling */
  }
}

function addEntry(h: AccountHistory, entry: Entry): void {
  h.entries.set(keyOf(entry.from, entry.id), entry);
  h.perSender.set(entry.from, (h.perSender.get(entry.from) ?? 0) + 1);
}

function removeEntry(h: AccountHistory, key: string): void {
  const entry = h.entries.get(key);
  if (!entry) {
    return;
  }
  h.entries.delete(key);
  const n = (h.perSender.get(entry.from) ?? 1) - 1;
  if (n <= 0) {
    h.perSender.delete(entry.from);
  } else {
    h.perSender.set(entry.from, n);
  }
}

function pruneExpired(h: AccountHistory, now: number): void {
  const cutoff = now - limits.retentionMs;
  for (const [key, entry] of h.entries) {
    if (entry.at >= cutoff) {
      // Entries are kept in first-admission order, so the rest are newer.
      // (A clock step backwards can break the order; the cap still bounds it.)
      break;
    }
    removeEntry(h, key);
  }
}

function evictOldest(h: AccountHistory, match: (e: Entry) => boolean): boolean {
  for (const [key, entry] of h.entries) {
    if (match(entry)) {
      removeEntry(h, key);
      return true;
    }
  }
  return false;
}

function enforceCaps(h: AccountHistory, from: number): void {
  // Both caps evict the lower tier first, so DMs forged under another
  // node's number (never the verified tier) only push out unverified ones.
  while ((h.perSender.get(from) ?? 0) > limits.maxPerSender) {
    if (
      !evictOldest(h, (e) => e.from === from && !e.verified) &&
      !evictOldest(h, (e) => e.from === from)
    ) {
      break;
    }
  }
  while (h.entries.size > limits.maxEntries) {
    if (!evictOldest(h, (e) => !e.verified) && !evictOldest(h, () => true)) break;
  }
}

function load(accountId: string, log: Log | undefined): AccountHistory {
  const existing = histories.get(accountId);
  if (existing) {
    return existing;
  }
  const h: AccountHistory = { entries: new Map(), perSender: new Map() };
  histories.set(accountId, h);
  if (memoryOnly) {
    return h;
  }
  let raw: string;
  try {
    raw = readFileSync(dmReplayHistoryPath(accountId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logError(
        log,
        "read",
        `[${accountId}] dm replay history: cannot read ${dmReplayHistoryPath(accountId)} (${String(err)}); starting empty`,
      );
    }
    return h;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const doc = parsed as Partial<FileShape> | undefined;
  if (!doc || typeof doc !== "object" || doc.version !== FILE_VERSION || !Array.isArray(doc.entries)) {
    logError(
      log,
      "read",
      `[${accountId}] dm replay history: ${dmReplayHistoryPath(accountId)} is unreadable or has an unknown format; starting empty (DMs older than 24 h are not checked until new ones are recorded)`,
    );
    return h;
  }
  const loaded: Entry[] = [];
  for (const row of doc.entries) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const [from, id, at, verified] = row;
    if (!validU32(from) || from === 0 || !validU32(id)) continue;
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) continue;
    loaded.push({ from, id, at, verified: verified === 1 });
  }
  // Restore first-admission order even if the file was edited by hand.
  loaded.sort((a, b) => a.at - b.at);
  for (const entry of loaded) {
    if (!h.entries.has(keyOf(entry.from, entry.id))) {
      addEntry(h, entry);
      enforceCaps(h, entry.from);
    }
  }
  pruneExpired(h, Date.now());
  return h;
}

function persist(accountId: string, h: AccountHistory, log: Log | undefined): void {
  if (memoryOnly) {
    return;
  }
  const path = dmReplayHistoryPath(accountId);
  const tmp = `${path}.tmp`;
  try {
    const file: FileShape = {
      version: FILE_VERSION,
      accountId,
      entries: [...h.entries.values()].map((e) => [e.from, e.id, e.at, e.verified ? 1 : 0]),
    };
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // 0600: the file shows who sent the gateway DMs, and when.
    writeFileSync(tmp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean */
    }
    logError(
      log,
      "write",
      `[${accountId}] dm replay history: write to ${path} failed (${String(err)}); the history stays in memory until the next successful write`,
    );
  }
}

export type DmReplayCheck = { replay: false } | { replay: true; firstAdmittedAt: number };

/**
 * Has this (from, packet id) already been admitted as a DM within the
 * retention window? Read-only. Never throws; any internal error answers
 * "not a replay" (the durability dedupe still applies).
 */
export function checkDmReplay(params: {
  accountId: string;
  from: number;
  packetId: number;
  now?: number;
  log?: Log;
}): DmReplayCheck {
  try {
    const h = load(params.accountId, params.log);
    const now = params.now ?? Date.now();
    const entry = h.entries.get(keyOf(params.from, params.packetId));
    if (!entry || now - entry.at > limits.retentionMs) {
      return { replay: false };
    }
    return { replay: true, firstAdmittedAt: entry.at };
  } catch {
    return { replay: false };
  }
}

/**
 * Record an admitted DM. Idempotent: an existing entry keeps its first
 * admission time. Never throws.
 */
export function recordDmAdmitted(params: {
  accountId: string;
  from: number;
  packetId: number;
  /** pki-verified with key continuity (not first contact). */
  verified: boolean;
  now?: number;
  log?: Log;
}): void {
  try {
    const h = load(params.accountId, params.log);
    const now = params.now ?? Date.now();
    pruneExpired(h, now);
    const key = keyOf(params.from, params.packetId);
    const existing = h.entries.get(key);
    if (existing && now - existing.at <= limits.retentionMs) {
      return;
    }
    if (existing) {
      removeEntry(h, key);
    }
    addEntry(h, { from: params.from, id: params.packetId, at: now, verified: params.verified });
    enforceCaps(h, params.from);
    persist(params.accountId, h, params.log);
  } catch (err) {
    logError(params.log, "record", `[${params.accountId}] dm replay history: record failed (${String(err)})`);
  }
}

const DROP_LOG_INTERVAL_MS = 60_000;
const dropLogState = new Map<string, { lastAt: number; suppressed: number }>();

function formatAge(ms: number): string {
  const hours = Math.max(0, ms) / 3_600_000;
  return hours >= 48 ? `${(hours / 24).toFixed(1)} d` : `${hours.toFixed(1)} h`;
}

/**
 * The distinct drop line for a DM replay. Throttled to one line per account
 * per minute; the next line reports how many were suppressed in between.
 * Metadata only, never the message text.
 */
export function logDmReplayDrop(params: {
  accountId: string;
  senderId: string;
  packetId: number;
  firstAdmittedAt: number;
  now?: number;
  log: Log;
}): void {
  const now = params.now ?? Date.now();
  const state = dropLogState.get(params.accountId) ?? { lastAt: 0, suppressed: 0 };
  dropLogState.set(params.accountId, state);
  if (state.lastAt !== 0 && now - state.lastAt < DROP_LOG_INTERVAL_MS) {
    state.suppressed += 1;
    return;
  }
  const suppressed = state.suppressed;
  state.lastAt = now;
  state.suppressed = 0;
  try {
    params.log(
      `meshtastic: drop DM replay (sender ${params.senderId} packet ${params.packetId} was first admitted ` +
        `${formatAge(now - params.firstAdmittedAt)} ago; the DM replay history keeps 30 days)` +
        (suppressed > 0 ? ` (${suppressed} more DM replay drop(s) since the last line)` : ""),
    );
  } catch {
    /* a log sink must never break inbound handling */
  }
}

/** Number of entries held for an account (status and tests). */
export function dmReplayHistorySize(accountId: string): number {
  return histories.get(accountId)?.entries.size ?? 0;
}

// ---------------------------------------------------------------------------
// Test hooks
// ---------------------------------------------------------------------------

/**
 * @internal Clears in-memory state; does not delete any file. With
 * memoryOnly the module neither reads nor writes files (the global test
 * setup uses this so unrelated tests never share a history on disk).
 */
export function resetDmReplayHistoryForTests(opts?: { memoryOnly?: boolean }): void {
  histories.clear();
  dropLogState.clear();
  testPath = undefined;
  memoryOnly = opts?.memoryOnly === true;
  lastErrorLogAt.clear();
  limits = {
    retentionMs: DM_REPLAY_RETENTION_MS,
    maxEntries: DM_REPLAY_MAX_ENTRIES,
    maxPerSender: DM_REPLAY_MAX_PER_SENDER,
  };
}

/** @internal Use this file for every account and turn persistence on. */
export function setDmReplayPathForTests(path: string | undefined): void {
  testPath = path;
  memoryOnly = false;
  histories.clear();
}

/** @internal Shrink the caps so eviction can be tested quickly. */
export function setDmReplayLimitsForTests(next: Partial<typeof limits>): void {
  limits = { ...limits, ...next };
}
