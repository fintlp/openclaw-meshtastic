// Outbound DMs with PKI requested and the recipient key bound (issue #91).
//
// @meshtastic/core 2.6.7 sendText/sendPacket have no PKI options, so a DM
// sent through them leaves the encryption choice to the radio. Firmware 2.5
// to 2.7 then encrypts a DM to a node without a known key with the CHANNEL
// key (v2.7.15 src/mesh/Router.cpp perhapsEncode), readable by anyone on a
// default-key channel. This module builds the ToRadio frame itself instead,
// with MeshPacket.pki_encrypted = true and, when the keybook has an anchor for
// the recipient, MeshPacket.public_key = that key. The firmware then:
//
// - refuses with Routing_Error.PKI_FAILED instead of falling back to the
//   channel key ("Client specifically requested PKI encryption"; every
//   version since v2.5.0), or PKI_SEND_FAIL_PUBLIC_KEY since 2.7.19 when it holds
//   no key for the recipient (v2.8.3 Router.cpp:1417);
// - refuses with PKI_FAILED when its NodeDB key differs from the requested
//   public_key (v2.8.3 Router.cpp:1420, v2.7.15 :623, v2.5.0 :475).
//
// Radios before 2.5 do not know fields 16/17 (v2.4.3 mesh.pb.h has neither)
// and would silently drop them, so the send path refuses DMs on those radios.
//
// The frame is encoded with the official schemas from @meshtastic/protobufs
// (2.8.x, the protobufs the firmware ships), not the copy bundled inside
// @meshtastic/core, which exports no create/toBinary. The bytes are identical
// to the earlier hand-written encoder (pinned by pki-dm.encode.test.ts).

import { create, toBinary } from "@bufbuild/protobuf";
import { Mesh, Portnums } from "@meshtastic/protobufs";
import { manualEntryFor } from "./identity-gate.js";
import { getKeyTombstone, getNodeKeyPin } from "./node-book.js";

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
/**
 * Encode ToRadio { packet: MeshPacket } for a PKI-requested text DM. Mirrors
 * the fields @meshtastic/core sendPacket sets (from, to, decoded, id,
 * want_ack, channel 0), plus public_key (16) and pki_encrypted (17).
 */
export function encodePkiDmToRadio(frame: PkiDmFrame): Uint8Array {
  if (frame.publicKey && frame.publicKey.length !== 32) {
    throw new Error("Meshtastic PKI DM: recipient public key must be 32 bytes");
  }
  const data = create(Mesh.DataSchema, {
    portnum: Portnums.PortNum.TEXT_MESSAGE_APP,
    payload: frame.payload,
    ...(frame.replyId ? { replyId: frame.replyId >>> 0 } : {}),
  });
  const packet = create(Mesh.MeshPacketSchema, {
    ...(frame.from ? { from: frame.from >>> 0 } : {}),
    to: frame.to >>> 0,
    payloadVariant: { case: "decoded", value: data },
    id: frame.id >>> 0,
    wantAck: true,
    ...(frame.publicKey ? { publicKey: frame.publicKey } : {}),
    pkiEncrypted: true,
  });
  return toBinary(
    Mesh.ToRadioSchema,
    create(Mesh.ToRadioSchema, { payloadVariant: { case: "packet", value: packet } }),
  );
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
 * return false here; the send path refuses those separately (fail closed,
 * see README "Encryption").
 */
export function isFirmwareWithoutPki(firmwareVersion: string | null | undefined): boolean {
  const v = parseFirmwareMajorMinor(firmwareVersion);
  return v !== null && (v.major < 2 || (v.major === 2 && v.minor < 5));
}
