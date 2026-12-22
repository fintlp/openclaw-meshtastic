import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ownerMeshNodeNums } from "./identity-gate.js";
import { getKeyTombstone, getNodeKeyPin } from "./node-book.js";
import {
  formatMeshtasticNodeId,
  isValidMeshtasticNodeNum,
  parseManualVerificationEntry,
  parseMeshtasticNodeNum,
} from "./normalize.js";
import { pluginStateDir } from "./state-dir.js";
import type { CoreConfig, MeshtasticAccountConfig } from "./types.js";

/**
 * Approval keys (issue #35): ties a DM approval to the node's key.
 *
 * allowFrom, the pairing store and commands.ownerAllowFrom name a node
 * number. The keybook pins the first key it sees for a number, but nobody
 * checked that this is the key of the node the owner approved. This store
 * records, per approved number, the key the approval is valid for:
 *
 * - pairing: the key of the DM that asked for the pairing code;
 * - an approval in the config: the key that is already pinned when the
 *   channel first starts with that approval;
 * - approvals older than this store: the key pinned before it existed, so an
 *   upgrade changes nothing for nodes the gateway already knows;
 * - otherwise none. The first DM is held until the owner accepts its key.
 *
 * Once an approval waits for its key, only the owner can give it one. A pin
 * learned later never does.
 */

export type ApprovalKeySource = "pairing" | "start" | "upgrade" | "owner";

type Binding = { keySha256: string; boundAt: number; source: ApprovalKeySource };
type PairingKey = { keySha256: string; at: number };

type ApprovalState = {
  /** Epoch seconds when this store was created; older pins count as known. */
  baselineAt: number;
  bindings: Map<number, Binding>;
  awaiting: Set<number>;
  /** Keys that asked for a pairing code, until the approval shows up. */
  pairing: Map<number, PairingKey>;
  /** False when an existing file could not be read: never overwrite it. */
  persist: boolean;
};

const FILE_VERSION = 1;
const PAIRING_KEYS_MAX = 50;
const PAIRING_KEY_TTL_S = 7 * 86_400;
const DIGEST = /^[0-9a-f]{64}$/;
const SOURCES: ReadonlySet<unknown> = new Set(["pairing", "start", "upgrade", "owner"]);

const states = new Map<string, ApprovalState>();
let testPath: string | undefined;
let memoryOnly = false;

type Log = (line: string) => void;

const nowSeconds = () => Math.floor(Date.now() / 1000);

export function keySha256OfBase64(publicKey: string): string {
  return createHash("sha256").update(Buffer.from(publicKey, "base64")).digest("hex");
}

/** Same form as meshtasticKeyFingerprint: the first 12 hex digits of the digest. */
export function fingerprintOfDigest(keySha256: string): string {
  return keySha256.slice(0, 12);
}

export function approvalKeysPath(accountId: string): string {
  if (testPath) {
    return testPath;
  }
  const base = `${pluginStateDir()}/meshtastic-approval-keys`;
  return accountId && accountId !== "default" ? `${base}.${accountId}.json` : `${base}.json`;
}

function emptyState(baselineAt: number): ApprovalState {
  return { baselineAt, bindings: new Map(), awaiting: new Set(), pairing: new Map(), persist: true };
}

function validNum(value: unknown): value is number {
  return typeof value === "number" && isValidMeshtasticNodeNum(value);
}

function seconds(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function parseState(raw: string): ApprovalState {
  const doc = JSON.parse(raw) as Record<string, unknown> | null;
  if (!doc || doc.version !== FILE_VERSION || !Array.isArray(doc.bindings) || !Array.isArray(doc.awaiting)) {
    throw new Error("unexpected format");
  }
  const state = emptyState(seconds(doc.baselineAt));
  for (const num of doc.awaiting) {
    if (validNum(num)) state.awaiting.add(num);
  }
  for (const entry of doc.bindings as Array<Record<string, unknown> | null>) {
    if (!validNum(entry?.num)) continue;
    if (typeof entry.keySha256 !== "string" || !DIGEST.test(entry.keySha256) || !SOURCES.has(entry.source)) {
      // A damaged entry must not look like an approval never seen before.
      state.awaiting.add(entry.num);
      continue;
    }
    state.bindings.set(entry.num, {
      keySha256: entry.keySha256,
      boundAt: seconds(entry.boundAt),
      source: entry.source as ApprovalKeySource,
    });
  }
  for (const entry of (Array.isArray(doc.pairing) ? doc.pairing : []) as Array<Record<string, unknown> | null>) {
    if (validNum(entry?.num) && typeof entry.keySha256 === "string" && DIGEST.test(entry.keySha256)) {
      state.pairing.set(entry.num, { keySha256: entry.keySha256, at: seconds(entry.at) });
    }
  }
  return state;
}

function stateFor(accountId: string, log?: Log): ApprovalState {
  const existing = states.get(accountId);
  if (existing) {
    return existing;
  }
  let state: ApprovalState;
  let raw: string | undefined;
  try {
    raw = memoryOnly ? undefined : readFileSync(approvalKeysPath(accountId), "utf8");
    state = raw === undefined ? emptyState(nowSeconds()) : parseState(raw);
  } catch (err) {
    if (raw === undefined && (err as NodeJS.ErrnoException).code === "ENOENT") {
      state = emptyState(nowSeconds());
    } else {
      // Fail closed: with baseline 0 no pin counts as known before, so every
      // approval without a key waits for the owner.
      state = emptyState(0);
      state.persist = raw !== undefined;
      log?.(
        `[${accountId}] meshtastic: WARN the approval key file could not be read (${String(err)}); ` +
          "the owner has to accept the keys of approved nodes again",
      );
    }
  }
  states.set(accountId, state);
  save(accountId, state, log);
  return state;
}

function save(accountId: string, state: ApprovalState, log?: Log): void {
  if (memoryOnly || !state.persist) {
    return;
  }
  try {
    const path = approvalKeysPath(accountId);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    const file = {
      version: FILE_VERSION,
      baselineAt: state.baselineAt,
      bindings: [...state.bindings].map(([num, b]) => ({ num, ...b })),
      awaiting: [...state.awaiting],
      pairing: [...state.pairing].map(([num, p]) => ({ num, ...p })),
    };
    writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    log?.(`[${accountId}] meshtastic: WARN approval keys not saved (${String(err)}); kept in memory`);
  }
}

function bind(
  accountId: string,
  state: ApprovalState,
  num: number,
  keySha256: string,
  source: ApprovalKeySource,
  log?: Log,
): void {
  state.bindings.set(num, { keySha256, boundAt: nowSeconds(), source });
  state.awaiting.delete(num);
  state.pairing.delete(num);
  save(accountId, state, log);
  log?.(
    `[${accountId}] meshtastic: approval of ${formatMeshtasticNodeId(num)} tied to key ` +
      `fp=${fingerprintOfDigest(keySha256)} (${source})`,
  );
}

/** Node numbers that the config approves for DMs or lists as owner. */
function configuredApprovals(accountConfig: MeshtasticAccountConfig, coreConfig: CoreConfig): Set<number> {
  const nums = ownerMeshNodeNums(coreConfig);
  for (const entry of accountConfig.allowFrom ?? []) {
    const num = parseMeshtasticNodeNum(String(entry));
    if (num !== undefined && isValidMeshtasticNodeNum(num)) {
      nums.add(num);
    }
  }
  return nums;
}

/**
 * Run at channel start, BEFORE the connection exists, so only keys pinned
 * earlier count. Returns the approvals that wait for the owner.
 */
export function syncApprovalKeysAtStart(params: {
  accountId: string;
  accountConfig: MeshtasticAccountConfig;
  coreConfig: CoreConfig;
  log?: Log;
}): number[] {
  const { accountId, accountConfig, log } = params;
  const state = stateFor(accountId, log);
  const keyBound = new Set(
    (accountConfig.pkiManuallyVerified ?? [])
      .map((entry) => parseManualVerificationEntry(String(entry)))
      .filter((entry) => entry?.key)
      .map((entry) => entry!.num),
  );
  const waiting: number[] = [];
  let changed = false;
  for (const num of configuredApprovals(accountConfig, params.coreConfig)) {
    if (keyBound.has(num) || state.bindings.has(num)) {
      continue;
    }
    if (!state.awaiting.has(num) && state.baselineAt > 0) {
      const known = getNodeKeyPin(accountId, num)?.publicKey ?? getKeyTombstone(accountId, num)?.key;
      if (known) {
        bind(accountId, state, num, keySha256OfBase64(known), "start", log);
        continue;
      }
    }
    changed ||= !state.awaiting.has(num);
    state.awaiting.add(num);
    waiting.push(num);
  }
  if (changed) {
    save(accountId, state, log);
  }
  return waiting;
}

export type ApprovalKeyVerdict = "ok" | "unconfirmed" | "mismatch";

/** Compare the key that authenticated a DM with the approval of its sender. */
export function checkApprovalKey(params: {
  accountId: string;
  num: number;
  keySha256: string;
  /** The sender is approved in the pairing store. */
  paired: boolean;
  log?: Log;
}): ApprovalKeyVerdict {
  const { accountId, num, keySha256, log } = params;
  const state = stateFor(accountId, log);
  const bound = state.bindings.get(num);
  if (bound) {
    return bound.keySha256 === keySha256 ? "ok" : "mismatch";
  }
  if (state.awaiting.has(num)) {
    return "unconfirmed";
  }
  const asked = state.pairing.get(num);
  if (params.paired && asked && nowSeconds() - asked.at <= PAIRING_KEY_TTL_S && asked.keySha256 === keySha256) {
    bind(accountId, state, num, keySha256, "pairing", log);
    return "ok";
  }
  const pin = getNodeKeyPin(accountId, num);
  if (!asked && pin && pin.firstSeenAt < state.baselineAt && keySha256OfBase64(pin.publicKey) === keySha256) {
    bind(accountId, state, num, keySha256, "upgrade", log);
    return "ok";
  }
  state.awaiting.add(num);
  save(accountId, state, log);
  return "unconfirmed";
}

/** True when the approval of this number already has a key. */
export function hasApprovalKey(accountId: string, num: number): boolean {
  return stateFor(accountId).bindings.has(num);
}

/** The owner accepted this key for the node. Never replaces another key. */
export function acceptApprovalKey(accountId: string, num: number, keySha256: string, log?: Log): boolean {
  const state = stateFor(accountId, log);
  const bound = state.bindings.get(num);
  if (bound) {
    return bound.keySha256 === keySha256;
  }
  bind(accountId, state, num, keySha256, "owner", log);
  return true;
}

/** A node that is not approved got a pairing code: its approval will be for this key. */
export function notePairingKey(accountId: string, num: number, keySha256: string | undefined, log?: Log): void {
  const state = stateFor(accountId, log);
  state.bindings.delete(num);
  state.awaiting.delete(num);
  state.pairing.delete(num);
  if (keySha256) {
    state.pairing.set(num, { keySha256, at: nowSeconds() });
    if (state.pairing.size > PAIRING_KEYS_MAX) {
      state.pairing.delete(state.pairing.keys().next().value!);
    }
  }
  save(accountId, state, log);
}

/** Operator re-pin: the approval stays, but the owner has to accept the new key. */
export function resetApprovalKey(accountId: string, num: number, log?: Log): void {
  const state = stateFor(accountId, log);
  if (state.bindings.delete(num)) {
    state.awaiting.add(num);
    save(accountId, state, log);
  }
}

/** @internal Forget everything in memory; optionally use this file or none. */
export function resetApprovalKeysForTests(opts: { path?: string; memoryOnly?: boolean } = {}): void {
  states.clear();
  testPath = opts.path;
  memoryOnly = opts.memoryOnly === true;
}
