import { randomInt } from "node:crypto";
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
 * Held messages live in memory only: a gateway restart drops them (fail
 * closed). Nothing here throws into the caller.
 */

export type WeakDmHoldMode = "hold" | "off";

export const WEAK_DM_HOLD_TTL_MS = 24 * 60 * 60 * 1000;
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
};

export type WeakDmReleaser = (message: MeshtasticInboundMessage) => Promise<void>;

// Kept on globalThis: the host may load the command entry and the channel
// runtime through different module loaders, which would otherwise give each
// its own copy of these maps.
type HoldState = { held: Map<string, HeldWeakDm>; releasers: Map<string, WeakDmReleaser> };
const STATE_KEY = Symbol.for("openclaw-meshtastic.weak-dm-hold.v1");
const globalState = globalThis as typeof globalThis & { [STATE_KEY]?: HoldState };
const state: HoldState = (globalState[STATE_KEY] ??= { held: new Map(), releasers: new Map() });
const held = state.held;
const releasers = state.releasers;

export function resolveWeakDmHoldMode(value: unknown): WeakDmHoldMode {
  return value === "off" ? "off" : "hold";
}

/** True when a DM with this identity grade must be held. Groups are never held here. */
export function isWeakDmGrade(grade: string | undefined): boolean {
  return grade !== "pki-verified";
}

function pruneExpired(now: number): void {
  for (const [code, entry] of held) {
    if (entry.expiresAt <= now) {
      held.delete(code);
    }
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
  now?: number;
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
    expiresAt: now + WEAK_DM_HOLD_TTL_MS,
    message,
  };
  held.set(entry.code, entry);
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
  }
  return entry;
}

/** Drops every held DM of an account (account stopped). */
export function dropHeldWeakDmsForAccount(accountId: string): number {
  let dropped = 0;
  for (const [code, entry] of held) {
    if (entry.accountId === accountId) {
      held.delete(code);
      dropped += 1;
    }
  }
  return dropped;
}

/** The running monitor registers how an approved DM re-enters the inbound path. */
export function registerWeakDmReleaser(accountId: string, release: WeakDmReleaser): () => void {
  releasers.set(accountId, release);
  return () => {
    if (releasers.get(accountId) === release) {
      releasers.delete(accountId);
    }
  };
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

/** @internal */
export function resetWeakDmHoldForTests(): void {
  held.clear();
  releasers.clear();
}
