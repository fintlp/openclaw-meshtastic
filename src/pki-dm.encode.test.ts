import { describe, expect, it } from "vitest";
import { fromBinary } from "@bufbuild/protobuf";
import { Mesh } from "@meshtastic/protobufs";
import { encodePkiDmToRadio } from "./pki-dm.js";

// The hand-written encoder used before the switch to @meshtastic/protobufs,
// kept verbatim as the byte-level reference.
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

type PkiDmFrame = {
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
function legacyEncodePkiDmToRadio(frame: PkiDmFrame): Uint8Array {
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


const KEY = Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff);
const TEXT = new TextEncoder().encode("hello mesh");
const LONG = new TextEncoder().encode("x".repeat(200));

const frames: Array<[string, PkiDmFrame]> = [
  ["key bound, no reply", { id: 123456789, to: 0x0000000a, from: null, payload: TEXT, publicKey: KEY }],
  ["no key (radio uses NodeDB)", { id: 1, to: 0xfffffffe, payload: TEXT, publicKey: null }],
  ["with from and reply id", { id: 999_999_999, to: 0x12345678, from: 0x0badcafe, payload: TEXT, replyId: 4242, publicKey: KEY }],
  ["high ids and node numbers", { id: 0xffffffff, to: 0xfffffffe, from: 0xffffffff, payload: LONG, replyId: 0xffffffff, publicKey: KEY }],
];

describe("encodePkiDmToRadio", () => {
  for (const [name, frame] of frames) {
    it(`produces the same bytes as the hand-written encoder: ${name}`, () => {
      expect(Buffer.from(encodePkiDmToRadio(frame)).toString("hex")).toBe(
        Buffer.from(legacyEncodePkiDmToRadio(frame)).toString("hex"),
      );
    });
  }

  it("an empty payload decodes the same (proto3 omits empty bytes; the old encoder wrote them)", () => {
    const frame: PkiDmFrame = { id: 7, to: 2, payload: new Uint8Array(), publicKey: null };
    const a = fromBinary(Mesh.ToRadioSchema, encodePkiDmToRadio(frame));
    const b = fromBinary(Mesh.ToRadioSchema, legacyEncodePkiDmToRadio(frame));
    expect(a).toEqual(b);
  });

  it("decodes as a PKI-requested text DM with the official 2.8 schema", () => {
    const frame = frames[2]![1];
    const toRadio = fromBinary(Mesh.ToRadioSchema, encodePkiDmToRadio(frame));
    expect(toRadio.payloadVariant.case).toBe("packet");
    const packet = toRadio.payloadVariant.value as Mesh.MeshPacket;
    expect(packet.pkiEncrypted).toBe(true);
    expect(packet.wantAck).toBe(true);
    expect(packet.to).toBe(frame.to);
    expect(packet.id).toBe(frame.id);
    expect(Buffer.from(packet.publicKey).equals(Buffer.from(KEY))).toBe(true);
    expect(packet.payloadVariant.case).toBe("decoded");
    const data = packet.payloadVariant.value as Mesh.Data;
    expect(data.portnum).toBe(1);
    expect(data.replyId).toBe(4242);
    expect(new TextDecoder().decode(data.payload)).toBe("hello mesh");
  });

  it("still rejects a key that is not 32 bytes", () => {
    expect(() =>
      encodePkiDmToRadio({ id: 1, to: 2, payload: TEXT, publicKey: new Uint8Array(31) }),
    ).toThrow(/32 bytes/);
  });
});
