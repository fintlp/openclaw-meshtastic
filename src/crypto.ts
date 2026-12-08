/**
 * AES-256-CTR decryption for Meshtastic channel-encrypted packets.
 *
 * When using TCP/serial transports, the device sends packets with encrypted
 * payloads (payloadVariant.case === "encrypted"). The HTTP transport decodes
 * them server-side, but @meshtastic/core does not implement client-side
 * decryption. This module fills that gap.
 *
 * Nonce layout (16 bytes, little-endian):
 *   Bytes 0-7:  packet ID (uint64 LE)
 *   Bytes 8-11: from node number (uint32 LE)
 *   Bytes 12-15: extra nonce / channel index (uint32 LE, usually 0)
 *
 * Algorithm: AES-{128,256}-CTR with the channel PSK as the key.
 * PSK length determines AES variant: 16 bytes → AES-128-CTR, 32 bytes → AES-256-CTR.
 */

import { createDecipheriv } from "node:crypto";

/**
 * Decrypt a Meshtastic channel-encrypted payload.
 *
 * @param ciphertext  Raw encrypted bytes from MeshPacket.payloadVariant.value (encrypted case)
 * @param psk         Channel pre-shared key (16 or 32 bytes)
 * @param fromNode    Source node number (meshPacket.from)
 * @param packetId    Packet ID (meshPacket.id)
 * @param channelIndex Optional channel index for nonce extra bytes (firmware 2.7+)
 * @returns Decrypted plaintext bytes, or null if decryption fails (wrong key / corrupted)
 */
export function decryptChannelPacket(
  ciphertext: Uint8Array,
  psk: Uint8Array,
  fromNode: number,
  packetId: number,
  channelIndex?: number,
): Uint8Array | null {
  try {
    const iv = constructNonce(fromNode, packetId, channelIndex ?? 0);
    const algo = psk.length === 32 ? "aes-256-ctr" : "aes-128-ctr";
    const decipher = createDecipheriv(algo, Buffer.from(psk), iv);
    return Buffer.concat([decipher.update(Buffer.from(ciphertext)), decipher.final()]);
  } catch {
    return null;
  }
}

/** Meshtastic default channel key ("AQ==", CLI `default` / `simple0`), from firmware `defaultpsk`. */
const DEFAULT_PSK = Object.freeze([
  0xd4, 0xf1, 0xbb, 0x3a, 0x20, 0x29, 0x07, 0x59,
  0xf0, 0xbc, 0xff, 0xab, 0xcf, 0x4e, 0x69, 0x01,
]);

/** Channel.Role values from the Meshtastic protobufs. */
export const CHANNEL_ROLE_DISABLED = 0;
export const CHANNEL_ROLE_PRIMARY = 1;
export const CHANNEL_ROLE_SECONDARY = 2;

/**
 * Expand a raw PSK value from channel settings into an AES key, mirroring the
 * firmware's `Channels::getKey` (src/mesh/Channels.cpp):
 *
 * - 0 bytes: no key (encryption off; a SECONDARY channel inherits the primary
 *   key, which {@link resolveChannelKey} handles).
 * - 1 byte `0x00`: encryption off.
 * - 1 byte `0x01`..`0xFF` (CLI `simpleN` is byte N+1): the default key with its last byte
 *   raised by `index - 1` (8-bit arithmetic, like the firmware's uint8_t).
 * - 2..15 bytes: zero-padded to 16 bytes (AES-128).
 * - 17..31 bytes: zero-padded to 32 bytes (AES-256).
 * - 16 or 32 bytes: used as-is. Longer values are invalid.
 *
 * Returns null when there is no usable key.
 */
export function expandPsk(rawPsk: Uint8Array): Uint8Array | null {
  const len = rawPsk.length;
  if (len === 0) {
    return null;
  }
  if (len === 1) {
    const index = rawPsk[0]!;
    if (index === 0) {
      return null;
    }
    const key = Uint8Array.from(DEFAULT_PSK);
    key[key.length - 1] = (key[key.length - 1]! + index - 1) & 0xff;
    return key;
  }
  if (len === 16 || len === 32) {
    return Uint8Array.from(rawPsk);
  }
  if (len < 16) {
    const key = new Uint8Array(16);
    key.set(rawPsk);
    return key;
  }
  if (len < 32) {
    const key = new Uint8Array(32);
    key.set(rawPsk);
    return key;
  }
  return null;
}

export type RawChannelKey = {
  /** Raw `ChannelSettings.psk`; undefined when the channel has no settings. */
  psk?: Uint8Array;
  /** `Channel.role`; undefined is treated as "not SECONDARY". */
  role?: number;
};

/**
 * Resolve the effective AES key for one channel, including the firmware rule
 * that a SECONDARY channel with an empty PSK uses the primary channel's key.
 * DISABLED channels never yield a key.
 */
export function resolveChannelKey(
  channel: RawChannelKey,
  primary: RawChannelKey | undefined,
): Uint8Array | null {
  if (channel.role === CHANNEL_ROLE_DISABLED || !channel.psk) {
    return null;
  }
  if (channel.psk.length === 0) {
    if (channel.role === CHANNEL_ROLE_SECONDARY && primary && primary !== channel) {
      return primary.psk && primary.psk.length > 0 ? expandPsk(primary.psk) : null;
    }
    return null;
  }
  return expandPsk(channel.psk);
}

function constructNonce(fromNode: number, packetId: number, extraNonce: number): Buffer {
  const iv = Buffer.alloc(16);
  // packetId as uint64 LE
  iv.writeBigUInt64LE(BigInt(packetId >>> 0), 0);
  // fromNode as uint32 LE
  iv.writeUInt32LE(fromNode >>> 0, 8);
  // extra nonce (channel index) as uint32 LE
  iv.writeUInt32LE(extraNonce >>> 0, 12);
  return iv;
}
