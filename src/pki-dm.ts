// Outbound DMs with PKI requested and the recipient key bound (issue #91).
//
// @meshtastic/core 2.6.7 sendText/sendPacket have no PKI options, so a DM
// sent through them leaves the encryption choice to the radio. Firmware 2.5
// to 2.7 then encrypts a DM to a node without a known key with the CHANNEL
// key (v2.7.15 src/mesh/Router.cpp perhapsEncode), readable by anyone on a
// default-key channel. This module hand-builds the ToRadio frame instead,
// with MeshPacket.pki_encrypted = true and, when the keybook has an anchor for
// the recipient, MeshPacket.public_key = that key. The firmware then:
//
// - refuses with Routing_Error.PKI_FAILED instead of falling back to the
//   channel key ("Client specifically requested PKI encryption"; every
//   version since v2.5.0), or PKI_SEND_FAIL_PUBLIC_KEY on 2.8 when it holds
//   no key for the recipient (v2.8.3 Router.cpp:1417);
// - refuses with PKI_FAILED when its NodeDB key differs from the requested
//   public_key (v2.8.3 Router.cpp:1420, v2.7.15 :623, v2.5.0 :475).
//
// Radios before 2.5 do not know fields 16/17 (v2.4.3 mesh.pb.h has neither)
// and would silently drop them, so the send path refuses DMs on those radios.
//
// The frame is encoded by hand: @meshtastic/core bundles @bufbuild/protobuf
// without exporting create/toBinary. Field numbers are from
// meshtastic/protobufs meshtastic/mesh.proto (v2.8.3); the tests decode the
// output with the library's own ToRadio schema.

import { manualEntryFor } from "./identity-gate.js";
import { getKeyTombstone, getNodeKeyPin } from "./node-book.js";

/** PortNum.TEXT_MESSAGE_APP */
const TEXT_MESSAGE_APP = 1;

const WIRE_VARINT = 0;
const WIRE_LEN = 2;
const WIRE_FIXED32 = 5;

class ProtoWriter {
  private readonly bytes: number[] = [];

  private varint(value: number): void {
    let v = value >>> 0;
    while (v > 0x7f) {
      this.bytes.push((v & 0x7f) | 0x80);
      v >>>= 7;
    }
    this.bytes.push(v);
  }

  private tag(field: number, wire: number): void {
    this.varint((field << 3) | wire);
  }

  uint(field: number, value: number): this {
    this.tag(field, WIRE_VARINT);
    this.varint(value);
    return this;
  }

  bool(field: number, value: boolean): this {
    return this.uint(field, value ? 1 : 0);
  }

  fixed32(field: number, value: number): this {
    const v = value >>> 0;
    this.tag(field, WIRE_FIXED32);
    this.bytes.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
    return this;
  }

  lengthDelimited(field: number, data: Uint8Array): this {
    this.tag(field, WIRE_LEN);
    this.varint(data.length);
    for (const b of data) {
      this.bytes.push(b);
    }
    return this;
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.bytes);
  }
}

export type PkiDmFrame = {
  /** MeshPacket.id; also the queue id the ACK/NAK is matched against. */
  id: number;
  /** Recipient node number (never broadcast; checked by the caller). */
  to: number;
  /** Gateway node number when known. The firmware overwrites it with 0 anyway. */
  from?: number | null;
  /** UTF-8 text payload of one chunk. */
  payload: Uint8Array;
  replyId?: number;
  /** 32-byte X25519 key the firmware must match, or null to let the radio use its NodeDB key. */
  publicKey: Uint8Array | null;
};

/**
 * Encode ToRadio { packet: MeshPacket } for a PKI-requested text DM. Mirrors
 * the fields @meshtastic/core sendPacket sets (from, to, decoded, id,
 * want_ack, channel 0), plus public_key (16) and pki_encrypted (17).
 */
export function encodePkiDmToRadio(frame: PkiDmFrame): Uint8Array {
  if (frame.publicKey && frame.publicKey.length !== 32) {
    throw new Error("Meshtastic PKI DM: recipient public key must be 32 bytes");
  }
  const data = new ProtoWriter()
    .uint(1, TEXT_MESSAGE_APP) // Data.portnum
    .lengthDelimited(2, frame.payload); // Data.payload
  if (frame.replyId) {
    data.fixed32(7, frame.replyId); // Data.reply_id
  }

  const packet = new ProtoWriter();
  if (frame.from) {
    packet.fixed32(1, frame.from); // MeshPacket.from
  }
  packet
    .fixed32(2, frame.to) // MeshPacket.to
    .lengthDelimited(4, data.finish()) // MeshPacket.decoded
    .fixed32(6, frame.id) // MeshPacket.id
    .bool(10, true); // MeshPacket.want_ack
  if (frame.publicKey) {
    packet.lengthDelimited(16, frame.publicKey); // MeshPacket.public_key
  }
  packet.bool(17, true); // MeshPacket.pki_encrypted

  return new ProtoWriter().lengthDelimited(1, packet.finish()).finish(); // ToRadio.packet
}

/**
 * Random non-zero 32-bit-safe packet id, same range as @meshtastic/core
 * generateRandId (0 would make the firmware pick its own id, and the queue
 * could then never match the ACK).
 */
export function generatePkiDmPacketId(): number {
  const seed = new Uint32Array(1);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    crypto.getRandomValues(seed);
    const id = Math.floor(seed[0]! * 2 ** -32 * 1e9);
    if (id > 0) {
      return id;
    }
  }
  throw new Error("Meshtastic PKI DM: could not generate a packet id");
}

export type DmRecipientKey = {
  /** Key to bind, or null when nothing anchors the node. */
  publicKey: Uint8Array | null;
  /**
   * config: key-bound pkiManuallyVerified entry (`!id=<key>`);
   * pin / tombstone: the keybook; none: no anchor, the radio uses its NodeDB key.
   */
  source: "config" | "pin" | "tombstone" | "none";
};

function keyFromBase64(b64: string | undefined): Uint8Array | null {
  if (!b64) {
    return null;
  }
  const buf = Buffer.from(b64, "base64");
  return buf.length === 32 ? new Uint8Array(buf) : null;
}

/**
 * The key a DM to this node must be encrypted to, strongest anchor first:
 *
 * 1. a key-bound `pkiManuallyVerified` entry (the only out-of-band binding);
 * 2. the keybook pin;
 * 3. the full key of a keybook eviction tombstone (the keybook treats it as
 *    the node's identity until the operator re-pins, so the send side does
 *    the same).
 *
 * Throws on a `pkiManuallyVerified` entry with an unusable key: never
 * silently downgrade a key-bound entry to a weaker binding.
 */
export function resolveDmRecipientKey(
  accountId: string,
  nodeNum: number,
  manualEntries?: string[],
): DmRecipientKey {
  const manual = manualEntryFor(manualEntries, nodeNum);
  if (manual?.keyInvalid) {
    throw new Error(
      "Meshtastic DM refused: the pkiManuallyVerified entry for this node has an invalid key " +
        "(expected canonical base64 of 32 bytes). Nothing was sent.",
    );
  }
  const configKey = keyFromBase64(manual?.key);
  if (configKey) {
    return { publicKey: configKey, source: "config" };
  }
  const pinKey = keyFromBase64(getNodeKeyPin(accountId, nodeNum)?.publicKey);
  if (pinKey) {
    return { publicKey: pinKey, source: "pin" };
  }
  const tombstoneKey = keyFromBase64(getKeyTombstone(accountId, nodeNum)?.key);
  if (tombstoneKey) {
    return { publicKey: tombstoneKey, source: "tombstone" };
  }
  return { publicKey: null, source: "none" };
}

/**
 * Major and minor from a firmware version string such as "2.7.15.567b8ea",
 * "v2.8.3" or "2.5.0-alpha". Null when missing or unparseable.
 */
export function parseFirmwareMajorMinor(
  firmwareVersion: string | null | undefined,
): { major: number; minor: number } | null {
  if (typeof firmwareVersion !== "string") {
    return null;
  }
  const m = /^v?(\d+)\.(\d+)/i.exec(firmwareVersion.trim());
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

/**
 * True when the radio firmware is known to be older than 2.5, the first
 * release with MeshPacket.pki_encrypted. Unknown or unparseable versions
 * return false: the DM is still sent with PKI requested (see README
 * "Encryption"), and the send path logs the unknown version once.
 */
export function isFirmwareWithoutPki(firmwareVersion: string | null | undefined): boolean {
  const v = parseFirmwareMajorMinor(firmwareVersion);
  return v !== null && (v.major < 2 || (v.major === 2 && v.minor < 5));
}
