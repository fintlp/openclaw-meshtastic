import { describe, expect, it } from "vitest";
import { MeshDevice, Types } from "@meshtastic/core";
import {
  CHANNEL_SETTINGS_USE_AEAD_FIELD,
  MESH_PACKET_XEDDSA_SIGNED_FIELD,
  readUnknownBool,
  readUseAead,
  readXeddsaSigned,
} from "./unknown-fields.js";

// #90: firmware 2.8 fields the bundled @meshtastic/protobufs 2.7.8 does not
// know. Field numbers checked against meshtastic/protobufs v2.8.3:
// MeshPacket.xeddsa_signed = 22 (mesh.proto), ChannelSettings.use_aead = 8
// (channel.proto). The packets below are hand-built wire bytes, decoded by
// the real library, so the test pins that the library keeps unknown fields.

// --- tiny protobuf writer (test fixture only) -------------------------------

function varint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

function tag(fieldNo: number, wireType: number): number[] {
  return varint((fieldNo << 3) | wireType);
}

function varintField(fieldNo: number, value: number): number[] {
  return [...tag(fieldNo, 0), ...varint(value)];
}

function fixed32Field(fieldNo: number, value: number): number[] {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0);
  return [...tag(fieldNo, 5), ...b];
}

function bytesField(fieldNo: number, bytes: number[] | Uint8Array): number[] {
  return [...tag(fieldNo, 2), ...varint(bytes.length), ...bytes];
}

function textData(text: string): number[] {
  // Data { portnum = 1 (TEXT_MESSAGE_APP), payload = 2 }
  return [...varintField(1, 1), ...bytesField(2, new TextEncoder().encode(text))];
}

/** MeshPacket { from=1 fixed32, to=2 fixed32, channel=3, decoded=4, id=6 fixed32 } plus extra bytes. */
function meshPacketBytes(extra: number[]): number[] {
  return [
    ...fixed32Field(1, 0x1234),
    ...fixed32Field(2, 0xffffffff),
    ...varintField(3, 0),
    ...bytesField(4, textData("hi")),
    ...fixed32Field(6, 77),
    ...extra,
  ];
}

function fromRadioPacket(meshPacket: number[]): Uint8Array {
  // FromRadio { id = 1, packet = 2 }
  return new Uint8Array([...varintField(1, 1), ...bytesField(2, meshPacket)]);
}

function fromRadioChannel(index: number, role: number, settings: number[]): Uint8Array {
  // FromRadio { channel = 10 } -> Channel { index = 1, settings = 2, role = 3 }
  const channel = [...varintField(1, index), ...bytesField(2, settings), ...varintField(3, role)];
  return new Uint8Array([...varintField(1, 2), ...bytesField(10, channel)]);
}

/** Feed FromRadio frames through the real MeshDevice decoder. */
async function decodeThroughLibrary(frames: Uint8Array[]) {
  const meshPackets: unknown[] = [];
  const channels: unknown[] = [];
  let done!: () => void;
  const finished = new Promise<void>((resolve) => {
    done = resolve;
  });
  const transport = {
    toDevice: new WritableStream({ write() {} }),
    fromDevice: new ReadableStream({
      start(controller) {
        for (const data of frames) {
          controller.enqueue({ type: "packet", data });
        }
        controller.close();
      },
    }),
    disconnect: () => Promise.resolve(),
  } as unknown as Types.Transport;
  const device = new MeshDevice(transport);
  device.events.onMeshPacket.subscribe((p: unknown) => {
    meshPackets.push(p);
    if (meshPackets.length + channels.length === frames.length) done();
  });
  device.events.onChannelPacket.subscribe((c: unknown) => {
    channels.push(c);
    if (meshPackets.length + channels.length === frames.length) done();
  });
  await Promise.race([
    finished,
    new Promise((_, reject) => setTimeout(() => reject(new Error("decode timeout")), 2000)),
  ]);
  return { meshPackets, channels };
}

// ---------------------------------------------------------------------------

describe("unknown field readers through the real library decoder (#90)", () => {
  it("reads MeshPacket.xeddsa_signed (field 22) that protobufs 2.7.8 does not know", async () => {
    const { meshPackets } = await decodeThroughLibrary([
      fromRadioPacket(meshPacketBytes(varintField(MESH_PACKET_XEDDSA_SIGNED_FIELD, 1))),
      fromRadioPacket(meshPacketBytes([])),
    ]);
    expect(meshPackets).toHaveLength(2);
    expect((meshPackets[0] as { from: number }).from).toBe(0x1234);
    expect(readXeddsaSigned(meshPackets[0])).toBe(true);
    expect(readXeddsaSigned(meshPackets[1])).toBe(false);
  });

  it("an explicit xeddsa_signed=false on the wire reads false; last occurrence wins", async () => {
    const { meshPackets } = await decodeThroughLibrary([
      fromRadioPacket(meshPacketBytes(varintField(22, 0))),
      fromRadioPacket(meshPacketBytes([...varintField(22, 1), ...varintField(22, 0)])),
      fromRadioPacket(meshPacketBytes([...varintField(22, 0), ...varintField(22, 1)])),
    ]);
    expect(meshPackets.map(readXeddsaSigned)).toEqual([false, false, true]);
  });

  it("reads ChannelSettings.use_aead (field 8) from a channel packet", async () => {
    const psk = new Uint8Array(16).fill(7);
    const { channels } = await decodeThroughLibrary([
      fromRadioChannel(1, 2, [
        ...bytesField(2, psk),
        ...bytesField(3, new TextEncoder().encode("Ops")),
        ...varintField(CHANNEL_SETTINGS_USE_AEAD_FIELD, 1),
      ]),
      fromRadioChannel(0, 1, [...bytesField(2, [1])]),
    ]);
    expect(channels).toHaveLength(2);
    const [ops, primary] = channels as Array<{ index: number; settings: unknown }>;
    expect(ops!.index).toBe(1);
    expect(readUseAead(ops!.settings)).toBe(true);
    expect(readUseAead(primary!.settings)).toBe(false);
  });

  it("a field 22 with the wrong wire type is not read as a signature", async () => {
    const { meshPackets } = await decodeThroughLibrary([
      fromRadioPacket(meshPacketBytes(bytesField(22, [1]))),
    ]);
    expect(readXeddsaSigned(meshPackets[0])).toBe(false);
  });
});

describe("readUnknownBool fail-safe behaviour (#90)", () => {
  const entry = (no: number, wireType: number, data: unknown) => ({ no, wireType, data });

  it("returns undefined for non-objects, missing or non-array $unknown", () => {
    expect(readUnknownBool(undefined, 22)).toBeUndefined();
    expect(readUnknownBool(null, 22)).toBeUndefined();
    expect(readUnknownBool("x", 22)).toBeUndefined();
    expect(readUnknownBool({}, 22)).toBeUndefined();
    expect(readUnknownBool({ $unknown: "nope" }, 22)).toBeUndefined();
    expect(readUnknownBool({ $unknown: [null, 5, "x"] }, 22)).toBeUndefined();
  });

  it("ignores malformed varints: empty, truncated, overlong, non-bytes", () => {
    const read = (data: unknown) => readUnknownBool({ $unknown: [entry(22, 0, data)] }, 22);
    expect(read(new Uint8Array([]))).toBeUndefined();
    expect(read(new Uint8Array([0x81]))).toBeUndefined(); // continuation bit on the last byte
    expect(read(new Uint8Array([0x01, 0x01]))).toBeUndefined(); // no continuation bit mid-varint
    expect(read(new Uint8Array(11).fill(0x81))).toBeUndefined(); // longer than 10 bytes
    expect(read([1])).toBeUndefined();
    expect(read(new Uint8Array([0x01]))).toBe(true);
    expect(read(new Uint8Array([0x81, 0x00]))).toBe(true); // non-canonical 1
    expect(read(new Uint8Array([0x80, 0x00]))).toBe(false); // non-canonical 0
  });

  it("skips other field numbers and other wire types", () => {
    const msg = {
      $unknown: [entry(21, 0, new Uint8Array([1])), entry(22, 2, new Uint8Array([1]))],
    };
    expect(readUnknownBool(msg, 22)).toBeUndefined();
    expect(readXeddsaSigned(msg)).toBe(false);
  });

  it("a malformed later occurrence does not erase a readable earlier one", () => {
    const msg = {
      $unknown: [entry(22, 0, new Uint8Array([1])), entry(22, 0, new Uint8Array([0x81]))],
    };
    expect(readUnknownBool(msg, 22)).toBe(true);
  });

  it("never throws on a hostile object", () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("boom");
        },
      },
    );
    expect(() => readUnknownBool(hostile, 22)).not.toThrow();
    expect(readXeddsaSigned(hostile)).toBe(false);
    expect(readUseAead(hostile)).toBe(false);
  });

  it("prefers a named boolean property (newer protobufs, #32) over unknown fields", () => {
    expect(readXeddsaSigned({ xeddsaSigned: true })).toBe(true);
    expect(
      readXeddsaSigned({ xeddsaSigned: false, $unknown: [entry(22, 0, new Uint8Array([1]))] }),
    ).toBe(false);
    expect(readUseAead({ useAead: true })).toBe(true);
    // A non-boolean named value is ignored, not coerced.
    expect(readXeddsaSigned({ xeddsaSigned: 1 })).toBe(false);
  });
});
