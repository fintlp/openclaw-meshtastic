/**
 * Hand-built Meshtastic frames for the test peer.
 *
 * @meshtastic/core 2.6.7 cannot set hop_limit or a packet id on a text
 * message, and cannot submit an already-encrypted frame. The harness needs
 * all three, so it encodes ToRadio { packet: MeshPacket } itself and sends it
 * with MeshDevice.sendRaw. Field numbers are from meshtastic/protobufs
 * mesh.proto (MeshPacket, Data, ToRadio), stable since 2.5.
 *
 * Firmware facts this relies on (meshtastic/firmware v2.7.15 and v2.8.3):
 * - MeshService::handleToRadio keeps a client-supplied packet id (it only
 *   picks one when id == 0) and resets from, next_hop and relay_node.
 * - Router::send skips encryption for a frame that arrives already in the
 *   `encrypted` variant ("phone-sourced" frames), so a channel-key DM can be
 *   built here even when the firmware would pick PKI for it.
 * - hop_limit 0 is kept when want_ack is false (Router.cpp: only want_ack
 *   with hop_limit 0 is raised to the default). Nodes in range hear the frame
 *   but do not relay it, so test DMs never travel further into the mesh.
 */
import { createCipheriv } from "node:crypto";

export const PORT_TEXT_MESSAGE_APP = 1;

class Writer {
  private readonly parts: number[] = [];

  varint(field: number, value: number): this {
    this.tag(field, 0);
    this.rawVarint(value);
    return this;
  }

  fixed32(field: number, value: number): this {
    this.tag(field, 5);
    const v = value >>> 0;
    this.parts.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }

  bytes(field: number, value: Uint8Array): this {
    this.tag(field, 2);
    this.rawVarint(value.length);
    for (const b of value) this.parts.push(b);
    return this;
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.parts);
  }

  private tag(field: number, wire: number): void {
    this.rawVarint(field * 8 + wire);
  }

  private rawVarint(value: number): void {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
      throw new Error(`varint out of range: ${value}`);
    }
    let v = value;
    while (v > 0x7f) {
      this.parts.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    this.parts.push(v);
  }
}

export type DataFields = {
  portnum: number;
  payload: Uint8Array;
  replyId?: number;
  /** Non-zero marks a tapback (emoji reaction). */
  emoji?: number;
};

/** meshtastic.Data: portnum=1, payload=2, reply_id=7 (fixed32), emoji=8 (fixed32). */
export function encodeData(d: DataFields): Uint8Array {
  const w = new Writer().varint(1, d.portnum).bytes(2, d.payload);
  if (d.replyId) w.fixed32(7, d.replyId);
  if (d.emoji) w.fixed32(8, d.emoji);
  return w.finish();
}

export type PacketFields = {
  to: number;
  id: number;
  hopLimit: number;
  wantAck: boolean;
  /** Channel index for a decoded frame; channel hash for an encrypted one. */
  channel: number;
  decoded?: DataFields;
  encrypted?: Uint8Array;
  pkiEncrypted?: boolean;
};

/**
 * meshtastic.ToRadio { packet = 1: MeshPacket { to=2 fixed32, channel=3,
 * decoded=4 | encrypted=5, id=6 fixed32, hop_limit=9, want_ack=10,
 * pki_encrypted=17 } }. `from` is left out: the firmware sets it.
 */
export function encodeToRadioPacket(p: PacketFields): Uint8Array {
  if ((p.decoded === undefined) === (p.encrypted === undefined)) {
    throw new Error("exactly one of decoded or encrypted");
  }
  if (p.to === 0xffffffff || p.to === 0) {
    throw new Error("refusing a broadcast destination");
  }
  if (!Number.isInteger(p.id) || p.id <= 0 || p.id > 0xffffffff) {
    throw new Error("packet id must be 1..2^32-1");
  }
  if (p.hopLimit < 0 || p.hopLimit > 7) {
    throw new Error("hop limit must be 0..7");
  }
  const mp = new Writer().fixed32(2, p.to);
  if (p.channel) mp.varint(3, p.channel);
  if (p.decoded) mp.bytes(4, encodeData(p.decoded));
  if (p.encrypted) mp.bytes(5, p.encrypted);
  mp.fixed32(6, p.id);
  if (p.hopLimit) mp.varint(9, p.hopLimit);
  if (p.wantAck) mp.varint(10, 1);
  if (p.pkiEncrypted) mp.varint(17, 1);
  return new Writer().bytes(1, mp.finish()).finish();
}

/** Packet ids in the same range as the library's generator (never 0). */
export function randomPacketId(): number {
  return (Math.floor(Math.random() * 0x7ffffffe) + 1) >>> 0;
}

/** The firmware's default channel key (Channels.h defaultpsk). */
export const DEFAULT_PSK = Uint8Array.from([
  0xd4, 0xf1, 0xbb, 0x3a, 0x20, 0x29, 0x07, 0x59, 0xf0, 0xbc, 0xff, 0xab, 0xcf, 0x4e, 0x69, 0x01,
]);

/**
 * Channel key as the firmware expands it (Channels::getKey): length 0 = no
 * crypto, length 1 = default key with the last byte raised by (index - 1),
 * 16 or 32 bytes used as is, other short keys zero-padded to 16.
 */
export function expandPsk(psk: Uint8Array): Uint8Array {
  if (psk.length === 0) return psk;
  if (psk.length === 1) {
    const index = psk[0]!;
    if (index === 0) return new Uint8Array(0);
    const key = Uint8Array.from(DEFAULT_PSK);
    key[15] = (key[15]! + index - 1) & 0xff;
    return key;
  }
  if (psk.length === 16 || psk.length === 32) return psk;
  if (psk.length < 16) {
    const key = new Uint8Array(16);
    key.set(psk);
    return key;
  }
  const key = new Uint8Array(32);
  key.set(psk.subarray(0, 32));
  return key;
}

function xorHash(bytes: Uint8Array): number {
  let h = 0;
  for (const b of bytes) h ^= b;
  return h;
}

/** Channels::generateHash: xor of the name bytes, xor of the expanded key bytes. */
export function channelHash(name: string, expandedKey: Uint8Array): number {
  return (xorHash(new TextEncoder().encode(name)) ^ xorHash(expandedKey)) & 0xff;
}

/** Display names of the modem presets; an unnamed primary channel uses its preset's name. */
export const PRESET_CHANNEL_NAMES: Record<number, string> = {
  0: "LongFast",
  1: "LongSlow",
  2: "VLongSlow",
  3: "MediumSlow",
  4: "MediumFast",
  5: "ShortSlow",
  6: "ShortFast",
  7: "LongMod",
  8: "ShortTurbo",
};

/**
 * AES-CTR as CryptoEngine::encryptPacket: nonce = packet id (u64 LE) then
 * sender node number (u32 LE) then four zero bytes; key length picks AES-128
 * or AES-256.
 */
export function channelEncrypt(key: Uint8Array, packetId: number, fromNode: number, plaintext: Uint8Array): Uint8Array {
  if (key.length !== 16 && key.length !== 32) {
    throw new Error("channel key must be 16 or 32 bytes (this channel has no encryption)");
  }
  const nonce = Buffer.alloc(16);
  nonce.writeUInt32LE(packetId >>> 0, 0);
  nonce.writeUInt32LE(0, 4);
  nonce.writeUInt32LE(fromNode >>> 0, 8);
  const cipher = createCipheriv(key.length === 16 ? "aes-128-ctr" : "aes-256-ctr", key, nonce);
  return Uint8Array.from(Buffer.concat([cipher.update(plaintext), cipher.final()]));
}
