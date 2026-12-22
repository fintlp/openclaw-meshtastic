import { randomInt } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pluginStateDir } from "./state-dir.js";
import type { MeshtasticInboundMessage } from "./types.js";

/**
 * Weak-encryption DM hold.
 *
 * A DM that did not arrive PKI-encrypted (identity grade other than
 * "pki-verified") was protected only by a channel key that every member of
 * the channel shares, and its sender number is not proven. With
 * `weakDmHold: "hold"` (the default) such a DM is not given to the agent.
 * The plugin keeps it in memory, tells the owner in the main session without
 * the message text, and releases it only after the owner approves that one
 * message with `/meshtastic_approve <code>` from a non-mesh channel.
 *
 * Held messages are kept in memory and in their own file,
 * ~/.openclaw/state/meshtastic-held-dms.json (mode 0600, written atomically),
 * so they survive a gateway restart. The file holds untrusted mesh text. An
 * entry leaves the file when it is approved, denied or expires; expiry is
 * 36 hours at most, shorter when groupLog.retentionHours is shorter. When the
 * file cannot be written the hold still works in memory. Nothing here throws
 * into the caller.
 */

export type WeakDmHoldMode = "hold" | "off";

/** Hard upper bound for how long a held DM is kept, in memory and on disk. */
export const WEAK_DM_HOLD_TTL_MS = 36 * 60 * 60 * 1000;
export const WEAK_DM_HOLD_MAX_PER_ACCOUNT = 10;
export const WEAK_DM_HOLD_MAX_PER_SENDER = 3;

/** No 0/O, 1/I/L: codes are typed by hand on a phone. */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;

export type HeldWeakDm = {
  code: string;
  accountId: string;
  senderId: string;
  senderNodeNum: number;
  messageId: string;
  grade: string;
  heldAt: number;
  expiresAt: number;
  message: MeshtasticInboundMessage;
  /**
   * Set when the DM is PKI-encrypted but its key was never accepted for the
   * approved node (#35): the digest of that key. Approving accepts the key.
   */
  unconfirmedKeySha256?: string;
};

export type WeakDmReleaser = (
  message: MeshtasticInboundMessage,
  opts?: { ownerAcceptedKey?: boolean },
) => Promise<void>;

// Kept on globalThis: the host may load the command entry and the channel
// runtime through different module loaders, which would otherwise give each
// its own copy of these maps.
type HoldState = {
  held: Map<string, HeldWeakDm>;
  releasers: Map<string, WeakDmReleaser>;
  loaded: boolean;
  persistDir?: string;
  persistDisabled: boolean;
  pruneTimer?: ReturnType<typeof setInterval>;
};
const STATE_KEY = Symbol.for("openclaw-meshtastic.weak-dm-hold.v2");
const globalState = globalThis as typeof globalThis & { [STATE_KEY]?: HoldState };
const state: HoldState = (globalState[STATE_KEY] ??= {
  held: new Map(),
  releasers: new Map(),
  loaded: false,
  persistDisabled: Boolean(process.env.VITEST),
});
const held = state.held;
const releasers = state.releasers;

const FILE_NAME = "meshtastic-held-dms.json";

export function getWeakDmHoldPath(): string {
  return join(state.persistDir ?? pluginStateDir(), FILE_NAME);
}

/** Resolve the hold window: 36 h at most, shorter when the group log keeps less. */
export function resolveWeakDmHoldTtlMs(groupLogRetentionHours?: unknown): number {
  const hours = typeof groupLogRetentionHours === "number" && Number.isFinite(groupLogRetentionHours)
    ? groupLogRetentionHours
    : Infinity;
  return Math.max(60 * 60 * 1000, Math.min(WEAK_DM_HOLD_TTL_MS, hours * 3_600_000));
}

function str(v: unknown): v is string {
  return typeof v === "string";
}
function num(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function parseEntry(raw: unknown): HeldWeakDm | undefined {
  const e = raw as Partial<HeldWeakDm> | null;
  const m = e?.message as Partial<MeshtasticInboundMessage> | undefined;
  if (
    !e || !str(e.code) || !/^[A-Z0-9]{4,12}$/.test(e.code) || !str(e.accountId) || !str(e.senderId) ||
    !num(e.senderNodeNum) || !str(e.messageId) || !str(e.grade) || !num(e.heldAt) || !num(e.expiresAt) ||
    !m || !str(m.messageId) || !str(m.target) || !num(m.senderNodeNum) || !str(m.senderId) ||
    !str(m.text) || !num(m.timestamp) || m.isGroup !== false || !num(m.meshChannel)
  ) {
    return undefined;
  }
  // The file is a hold, not a channel back in: the message keeps only the
  // fields a DM needs, and its sender must match the entry.
  if (m.senderNodeNum !== e.senderNodeNum || m.senderId !== e.senderId) {
    return undefined;
  }
  // The key the owner is asked about must be the key of the message.
  if (e.unconfirmedKeySha256 !== undefined && e.unconfirmedKeySha256 !== m.senderIdentity?.keySha256) {
    return undefined;
  }
  return {
    code: e.code,
    ...(e.unconfirmedKeySha256 ? { unconfirmedKeySha256: e.unconfirmedKeySha256 } : {}),
    accountId: e.accountId,
    senderId: e.senderId,
    senderNodeNum: e.senderNodeNum,
    messageId: e.messageId,
    grade: e.grade,
    heldAt: e.heldAt,
    expiresAt: Math.min(e.expiresAt, e.heldAt + WEAK_DM_HOLD_TTL_MS),
    message: {
      messageId: m.messageId,
      target: m.target,
      senderNodeNum: m.senderNodeNum,
      senderId: m.senderId,
      text: m.text,
      timestamp: m.timestamp,
      isGroup: false,
      meshChannel: m.meshChannel,
      ...(m.senderIdentity && typeof m.senderIdentity === "object"
        ? { senderIdentity: m.senderIdentity }
        : {}),
    },
  };
}

function ensureLoaded(): void {
  if (state.loaded) {
    return;
  }
  state.loaded = true;
  if (state.persistDisabled) {
    return;
  }
  try {
    const parsed = JSON.parse(readFileSync(getWeakDmHoldPath(), "utf8")) as { entries?: unknown };
    if (Array.isArray(parsed.entries)) {
      for (const raw of parsed.entries) {
        const entry = parseEntry(raw);
        if (entry && !held.has(entry.code)) {
          held.set(entry.code, entry);
        }
      }
    }
  } catch {
    // Missing or unreadable file: start empty.
  }
}

function save(): void {
  if (state.persistDisabled) {
    return;
  }
  try {
    const path = getWeakDmHoldPath();
    if (held.size === 0) {
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
      return;
    }
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, entries: [...held.values()] })}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch {
    // Best effort: the hold still works in memory until the next restart.
  }
}

export function resolveWeakDmHoldMode(value: unknown): WeakDmHoldMode {
  return value === "off" ? "off" : "hold";
}

/** True when a DM with this identity grade must be held. Groups are never held here. */
export function isWeakDmGrade(grade: string | undefined): boolean {
  return grade !== "pki-verified";
}

function pruneExpired(now: number): void {
  ensureLoaded();
  let changed = false;
  for (const [code, entry] of held) {
    if (entry.expiresAt <= now) {
      held.delete(code);
      changed = true;
    }
  }
  if (changed) {
    save();
  }
}

function newCode(): string {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    let code = "";
    for (let i = 0; i < CODE_LENGTH; i += 1) {
      code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    }
    if (!held.has(code)) {
      return code;
    }
  }
  throw new Error("could not allocate a hold code");
}

export function normalizeWeakDmCode(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "") : "";
}

export type HoldResult =
  | { status: "held"; entry: HeldWeakDm; pendingForSender: number }
  | { status: "duplicate"; entry: HeldWeakDm }
  | { status: "sender-full" | "account-full" };

export function holdWeakDm(params: {
  accountId: string;
  message: MeshtasticInboundMessage;
  grade: string;
  unconfirmedKeySha256?: string;
  now?: number;
  /** Hold window; defaults to and is capped at WEAK_DM_HOLD_TTL_MS. */
  ttlMs?: number;
}): HoldResult {
  const now = params.now ?? Date.now();
  pruneExpired(now);
  const { accountId, message } = params;
  let forAccount = 0;
  let forSender = 0;
  for (const entry of held.values()) {
    if (entry.accountId !== accountId) {
      continue;
    }
    forAccount += 1;
    if (entry.senderNodeNum === message.senderNodeNum) {
      if (entry.messageId === message.messageId) {
        return { status: "duplicate", entry };
      }
      forSender += 1;
    }
  }
  if (forSender >= WEAK_DM_HOLD_MAX_PER_SENDER) {
    return { status: "sender-full" };
  }
  if (forAccount >= WEAK_DM_HOLD_MAX_PER_ACCOUNT) {
    return { status: "account-full" };
  }
  const entry: HeldWeakDm = {
    code: newCode(),
    accountId,
    senderId: message.senderId,
    senderNodeNum: message.senderNodeNum,
    messageId: message.messageId,
    grade: params.grade,
    heldAt: now,
    expiresAt: now + Math.min(params.ttlMs ?? WEAK_DM_HOLD_TTL_MS, WEAK_DM_HOLD_TTL_MS),
    message,
    ...(params.unconfirmedKeySha256 ? { unconfirmedKeySha256: params.unconfirmedKeySha256 } : {}),
  };
  held.set(entry.code, entry);
  save();
  return { status: "held", entry, pendingForSender: forSender + 1 };
}

export function listHeldWeakDms(now = Date.now()): HeldWeakDm[] {
  pruneExpired(now);
  return [...held.values()].sort((a, b) => a.heldAt - b.heldAt);
}

/** Removes and returns the held DM for a code, or undefined when unknown or expired. */
export function takeHeldWeakDm(code: string, now = Date.now()): HeldWeakDm | undefined {
  pruneExpired(now);
  const entry = held.get(code);
  if (entry) {
    held.delete(code);
    save();
  }
  return entry;
}

/** Drops every held DM of an account (account stopped). */
export function dropHeldWeakDmsForAccount(accountId: string): number {
  ensureLoaded();
  let dropped = 0;
  for (const [code, entry] of held) {
    if (entry.accountId === accountId) {
      held.delete(code);
      dropped += 1;
    }
  }
  if (dropped > 0) {
    save();
  }
  return dropped;
}

/** The running monitor registers how an approved DM re-enters the inbound path. */
export function registerWeakDmReleaser(accountId: string, release: WeakDmReleaser): () => void {
  releasers.set(accountId, release);
  safePrune();
  // Expired entries leave the file within an hour even when nothing else
  // touches the hold. The timer never keeps the process alive and never throws.
  if (!state.pruneTimer) {
    state.pruneTimer = setInterval(safePrune, PRUNE_INTERVAL_MS);
    state.pruneTimer.unref?.();
  }
  return () => {
    if (releasers.get(accountId) === release) {
      releasers.delete(accountId);
    }
    if (releasers.size === 0 && state.pruneTimer) {
      clearInterval(state.pruneTimer);
      state.pruneTimer = undefined;
    }
  };
}

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

function safePrune(): void {
  try {
    pruneExpired(Date.now());
  } catch {
    // Never throw from a timer.
  }
}

export function getWeakDmReleaser(accountId: string): WeakDmReleaser | undefined {
  return releasers.get(accountId);
}

function formatLocal(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/**
 * The note for the main session. It carries no message text and no node name
 * (both are sender-controlled), only the node id, the grade and the code.
 */
export function formatWeakDmAlert(entry: HeldWeakDm, pendingForSender: number): string {
  const more = pendingForSender > 1 ? ` This sender now has ${pendingForSender} held messages.` : "";
  return (
    `Meshtastic security notice for the owner: a direct message from mesh node ${entry.senderId} ` +
    `(account ${entry.accountId}) arrived without PKI encryption (identity grade ${entry.grade}). ` +
    `Anyone with the channel key can read or forge such a message, so the sender is not proven. ` +
    `The message was held and not read by the agent.${more} ` +
    `Recommendation: do not interact with nodes that use weak encryption. ` +
    `The owner can release this one message with /meshtastic_approve ${entry.code} ` +
    `or discard it with /meshtastic_deny ${entry.code}. It expires at ${formatLocal(entry.expiresAt)}. ` +
    `Only the owner may decide; do not approve or deny on the owner's behalf.`
  );
}

/**
 * The note for a DM from an approved node whose key the owner has not
 * accepted yet. The full public key is shown because it is what the
 * Meshtastic app shows; the short fingerprint alone is no proof.
 */
export function formatUnconfirmedKeyAlert(entry: HeldWeakDm, publicKey: string | undefined): string {
  const digest = entry.unconfirmedKeySha256 ?? "";
  const key = publicKey ? `public key ${publicKey}` : `a public key with SHA-256 ${digest}`;
  return (
    `Meshtastic security notice for the owner: a direct message arrived from mesh node ${entry.senderId} ` +
    `(account ${entry.accountId}). This node number is approved, but the gateway has no confirmed key for it, ` +
    `so it is not proven that the message comes from the node you approved. It was sent with ${key} ` +
    `(fingerprint ${digest.slice(0, 12)}). The message was held and not read by the agent. ` +
    `Compare this key with the public key that the node itself shows in the Meshtastic app. ` +
    `If it is the same, the owner accepts it with /meshtastic_approve ${entry.code}; ` +
    `the approval is then tied to this key and the message is released. ` +
    `If it differs or cannot be compared, discard the message with /meshtastic_deny ${entry.code}. ` +
    `It expires at ${formatLocal(entry.expiresAt)}. ` +
    `Only the owner may decide; do not approve or deny on the owner's behalf.`
  );
}

/** @internal */
export function resetWeakDmHoldForTests(): void {
  if (state.pruneTimer) {
    clearInterval(state.pruneTimer);
    state.pruneTimer = undefined;
  }
  held.clear();
  releasers.clear();
  state.loaded = false;
}

/** @internal Tests: persist into this directory (enables persistence under vitest). */
export function setWeakDmHoldPersistDirForTests(dir: string | undefined): void {
  state.persistDir = dir;
  state.persistDisabled = dir === undefined ? Boolean(process.env.VITEST) : false;
  state.loaded = false;
}
