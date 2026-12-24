import { readUseAead } from "./unknown-fields.js";

/**
 * What the attached node reports about its own channels (#90): index, role,
 * name and encryption mode. Filled by the monitor from the node's channel
 * packets, read by status and the channel directory. Display only: nothing
 * here decides admission, identity or policy. The channel key itself is never
 * stored, only whether one is set.
 */
export type MeshtasticChannelEncryption = "none" | "aes-ctr" | "aes-ccm";

export type MeshtasticChannelInfo = {
  index: number;
  role: "primary" | "secondary";
  /** Channel name as the node reports it; empty for a primary channel using the preset name. */
  name: string;
  /** Only for a primary channel without a name: the preset's name, which the apps show instead. */
  presetName?: string;
  /** ChannelSettings.use_aead (firmware 2.8+, experimental): AES-CCM with an authentication tag. */
  useAead: boolean;
  encryption: MeshtasticChannelEncryption;
};

const CHANNEL_NAME_MAX = 12;
const channelInfo = new Map<string, Map<number, MeshtasticChannelInfo>>();
const presetNames = new Map<string, string>();

function roleOf(role: unknown): "primary" | "secondary" | null {
  // Channel.Role: DISABLED = 0, PRIMARY = 1, SECONDARY = 2.
  if (role === 1) return "primary";
  if (role === 2) return "secondary";
  return null;
}

function encryptionOf(psk: unknown, useAead: boolean): MeshtasticChannelEncryption {
  // No key, or the single byte 0, means no encryption.
  const bytes = psk instanceof Uint8Array ? psk : undefined;
  if (!bytes || bytes.length === 0 || (bytes.length === 1 && bytes[0] === 0)) {
    return "none";
  }
  return useAead ? "aes-ccm" : "aes-ctr";
}

function cleanName(name: unknown): string {
  if (typeof name !== "string") {
    return "";
  }
  // Names come off the radio: keep them short and free of control characters.
  return [...name.replace(/[\u0000-\u001f\u007f]/g, "")].slice(0, CHANNEL_NAME_MAX).join("");
}

/** Record one channel packet from the node. Malformed input is ignored. */
export function recordChannelInfo(accountId: string, channel: unknown): void {
  try {
    if (!channel || typeof channel !== "object") {
      return;
    }
    const c = channel as { index?: unknown; role?: unknown; settings?: unknown };
    const index = typeof c.index === "number" ? c.index : 0;
    if (!Number.isInteger(index) || index < 0 || index > 7) {
      return;
    }
    let book = channelInfo.get(accountId);
    if (!book) {
      book = new Map();
      channelInfo.set(accountId, book);
    }
    const role = roleOf(c.role);
    if (!role) {
      book.delete(index);
      return;
    }
    const settings =
      c.settings && typeof c.settings === "object"
        ? (c.settings as { name?: unknown; psk?: unknown })
        : {};
    const useAead = readUseAead(settings);
    book.set(index, {
      index,
      role,
      name: cleanName(settings.name),
      useAead,
      encryption: encryptionOf(settings.psk, useAead),
    });
  } catch {
    // Status data must never break the packet handlers.
  }
}

/** Remember the preset's name from the node's LoRa settings; undefined forgets it. */
export function recordPresetName(accountId: string, presetName: string | undefined): void {
  if (presetName) {
    presetNames.set(accountId, presetName);
  } else {
    presetNames.delete(accountId);
  }
}

/** A copy with the preset's name added on reading, because the settings and the channels arrive in any order. */
function withPresetName(accountId: string, info: MeshtasticChannelInfo): MeshtasticChannelInfo {
  const presetName = info.role === "primary" && !info.name ? presetNames.get(accountId) : undefined;
  return presetName ? { ...info, presetName } : { ...info };
}

/** Forget an account's channels and preset (a new connection replays them). */
export function clearChannelInfo(accountId: string): void {
  channelInfo.delete(accountId);
  presetNames.delete(accountId);
}

/** Active channels the node reported, sorted by index. Empty when unknown. */
export function listChannelInfo(accountId: string): MeshtasticChannelInfo[] {
  const book = channelInfo.get(accountId);
  if (!book) {
    return [];
  }
  return [...book.values()].sort((a, b) => a.index - b.index).map((info) => withPresetName(accountId, info));
}

export function getChannelInfo(accountId: string, index: number): MeshtasticChannelInfo | undefined {
  const info = channelInfo.get(accountId)?.get(index);
  return info ? withPresetName(accountId, info) : undefined;
}

/** One-line summary for logs, e.g. `0 primary "" aes-ctr, 1 secondary "Ops" aes-ccm`. */
export function formatChannelInfoSummary(channels: MeshtasticChannelInfo[]): string {
  if (channels.length === 0) {
    return "none reported";
  }
  return channels
    .map((c) => `${c.index} ${c.role} ${JSON.stringify(c.name)} ${c.encryption}`)
    .join(", ");
}

/** @internal */
export function resetChannelInfoForTests(): void {
  channelInfo.clear();
  presetNames.clear();
}
