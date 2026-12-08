import { createDecipheriv } from "node:crypto";
import { Protobuf } from "@meshtastic/core";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PSK,
  PORT_TEXT_MESSAGE_APP,
  channelEncrypt,
  channelHash,
  encodeData,
  encodeToRadioPacket,
  expandPsk,
} from "./frames.js";

type Field = { no: number; wire: number; value: number | Uint8Array };

/** Minimal protobuf reader for the test: varint, fixed32 and length-delimited only. */
function readFields(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = (): number => {
    let shift = 0;
    let v = 0;
    for (;;) {
      const b = buf[i++]!;
      v += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return v;
      shift += 7;
    }
  };
  while (i < buf.length) {
    const tag = varint();
    const no = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 0) out.push({ no, wire, value: varint() });
    else if (wire === 5) {
      out.push({ no, wire, value: (buf[i]! | (buf[i + 1]! << 8) | (buf[i + 2]! << 16) | (buf[i + 3]! << 24)) >>> 0 });
      i += 4;
    } else if (wire === 2) {
      const len = varint();
      out.push({ no, wire, value: buf.slice(i, i + len) });
      i += len;
    } else throw new Error(`unexpected wire type ${wire}`);
  }
  return out;
}

function fieldNo(schema: { fields: Array<{ localName: string; number: number }> }, name: string): number {
  const f = schema.fields.find((x) => x.localName === name);
  if (!f) throw new Error(`no field ${name}`);
  return f.number;
}

describe("frames: field numbers match the official protobuf schemas bundled with @meshtastic/core", () => {
  it("MeshPacket, Data, ToRadio", () => {
    const mp = Protobuf.Mesh.MeshPacketSchema as unknown as { fields: Array<{ localName: string; number: number }> };
    const data = Protobuf.Mesh.DataSchema as unknown as { fields: Array<{ localName: string; number: number }> };
    const tr = Protobuf.Mesh.ToRadioSchema as unknown as { fields: Array<{ localName: string; number: number }> };
    expect([fieldNo(mp, "to"), fieldNo(mp, "channel"), fieldNo(mp, "decoded"), fieldNo(mp, "encrypted"), fieldNo(mp, "id"), fieldNo(mp, "hopLimit"), fieldNo(mp, "wantAck"), fieldNo(mp, "pkiEncrypted")]).toEqual([2, 3, 4, 5, 6, 9, 10, 17]);
    expect([fieldNo(data, "portnum"), fieldNo(data, "payload"), fieldNo(data, "replyId"), fieldNo(data, "emoji")]).toEqual([1, 2, 7, 8]);
    expect(fieldNo(tr, "packet")).toBe(1);
    expect(Protobuf.Portnums.PortNum.TEXT_MESSAGE_APP).toBe(PORT_TEXT_MESSAGE_APP);
  });
});

describe("frames: encoding", () => {
  it("encodes a decoded DM with hop limit 0, no ack, explicit id", () => {
    const frame = encodeToRadioPacket({
      to: 0xa1b2c3d4,
      id: 123456789,
      hopLimit: 0,
      wantAck: false,
      channel: 0,
      decoded: { portnum: 1, payload: new TextEncoder().encode("hi"), replyId: 42, emoji: 1 },
    });
    const top = readFields(frame);
    expect(top).toHaveLength(1);
    expect(top[0]!.no).toBe(1);
    const mp = readFields(top[0]!.value as Uint8Array);
    const by = (no: number): Field[] => mp.filter((f) => f.no === no);
    expect(by(2)[0]!.value).toBe(0xa1b2c3d4);
    expect(by(6)[0]!.value).toBe(123456789);
    expect(by(9)).toHaveLength(0); // hop_limit 0 is the proto3 default, not written
    expect(by(10)).toHaveLength(0);
    expect(by(1)).toHaveLength(0); // from is left to the firmware
    const data = readFields(by(4)[0]!.value as Uint8Array);
    expect(data.find((f) => f.no === 1)!.value).toBe(1);
    expect(Buffer.from(data.find((f) => f.no === 2)!.value as Uint8Array).toString()).toBe("hi");
    expect(data.find((f) => f.no === 7)!.value).toBe(42);
    expect(data.find((f) => f.no === 8)!.value).toBe(1);
  });

  it("encodes an encrypted frame with the channel hash", () => {
    const frame = encodeToRadioPacket({ to: 5, id: 7, hopLimit: 2, wantAck: false, channel: 8, encrypted: Uint8Array.from([1, 2, 3]) });
    const mp = readFields(readFields(frame)[0]!.value as Uint8Array);
    expect(mp.find((f) => f.no === 3)!.value).toBe(8);
    expect(Array.from(mp.find((f) => f.no === 5)!.value as Uint8Array)).toEqual([1, 2, 3]);
    expect(mp.find((f) => f.no === 9)!.value).toBe(2);
    expect(mp.find((f) => f.no === 4)).toBeUndefined();
  });

  it("refuses broadcast, bad ids, hop limits and ambiguous payloads", () => {
    const base = { id: 1, hopLimit: 0, wantAck: false, channel: 0, decoded: { portnum: 1, payload: new Uint8Array(1) } };
    expect(() => encodeToRadioPacket({ ...base, to: 0xffffffff })).toThrow(/broadcast/);
    expect(() => encodeToRadioPacket({ ...base, to: 0 })).toThrow(/broadcast/);
    expect(() => encodeToRadioPacket({ ...base, to: 1, id: 0 })).toThrow(/packet id/);
    expect(() => encodeToRadioPacket({ ...base, to: 1, hopLimit: 8 })).toThrow(/hop limit/);
    expect(() => encodeToRadioPacket({ ...base, to: 1, encrypted: new Uint8Array(1) })).toThrow(/exactly one/);
  });

  it("encodes large fixed32 values and payloads over 127 bytes", () => {
    const payload = new Uint8Array(300).fill(65);
    const data = readFields(encodeData({ portnum: 1, payload, replyId: 0xffffffff }));
    expect((data.find((f) => f.no === 2)!.value as Uint8Array).length).toBe(300);
    expect(data.find((f) => f.no === 7)!.value).toBe(0xffffffff);
  });
});

describe("frames: channel crypto", () => {
  it("expands the default key like Channels::getKey", () => {
    expect(Array.from(expandPsk(Uint8Array.from([1])))).toEqual(Array.from(DEFAULT_PSK));
    const k2 = expandPsk(Uint8Array.from([2]));
    expect(k2[15]).toBe(0x02);
    expect(expandPsk(Uint8Array.from([0]))).toHaveLength(0);
    expect(expandPsk(new Uint8Array(5))).toHaveLength(16);
    expect(expandPsk(new Uint8Array(20))).toHaveLength(32);
  });

  it("gives the well-known hash 8 for the default LongFast channel", () => {
    expect(channelHash("LongFast", expandPsk(Uint8Array.from([1])))).toBe(8);
  });

  it("encrypts with nonce = packet id (u64 LE) + sender (u32 LE) + zero", () => {
    const key = expandPsk(Uint8Array.from([1]));
    const plain = new TextEncoder().encode("hello mesh");
    const enc = channelEncrypt(key, 0x01020304, 0xa1b2c3d4, plain);
    const nonce = Buffer.from([4, 3, 2, 1, 0, 0, 0, 0, 0xd4, 0xc3, 0xb2, 0xa1, 0, 0, 0, 0]);
    const d = createDecipheriv("aes-128-ctr", key, nonce);
    expect(Buffer.concat([d.update(enc), d.final()]).toString()).toBe("hello mesh");
    expect(() => channelEncrypt(new Uint8Array(0), 1, 1, plain)).toThrow(/no encryption/);
  });
});
