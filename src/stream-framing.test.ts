import net from "node:net";
import { create, toBinary } from "@bufbuild/protobuf";
import { Mesh } from "@meshtastic/protobufs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectMeshtasticDevice, disconnectMeshtasticDevice } from "./device-client.js";
import {
  createFrameReader,
  installStreamFraming,
  MAX_FRAME_PAYLOAD_BYTES,
} from "./stream-framing.js";

const frame = (payload: ArrayLike<number>) =>
  Uint8Array.from([0x94, 0xc3, payload.length >> 8, payload.length & 0xff, ...Array.from(payload)]);
const join = (...parts: ArrayLike<number>[]) =>
  Uint8Array.from(parts.flatMap((part) => Array.from(part)));
const plain = (payloads: Uint8Array[]) => payloads.map((payload) => Array.from(payload));

// Start bytes inside a payload, a stray 0x94, log text and an impossible length.
const awkwardStream = join(
  frame([1, 2, 3]),
  frame([9, 0x94, 0xc3, 0x20, 0x10, 7]),
  [0x41, 0x94, 0x42, 0x0a],
  frame([4]),
  [0x94, 0xc3, 0xff, 0xff],
  [0x94],
  frame([5, 0x94]),
  frame([0xc3, 6]),
);
const awkwardPayloads = [[1, 2, 3], [9, 0x94, 0xc3, 0x20, 0x10, 7], [4], [5, 0x94], [0xc3, 6]];

describe("createFrameReader", () => {
  it("finds every frame between and around awkward bytes", () => {
    expect(plain(createFrameReader()(awkwardStream))).toEqual(awkwardPayloads);
  });

  it("gives the same result for every chunk size", () => {
    for (let size = 1; size <= awkwardStream.length; size += 1) {
      const read = createFrameReader();
      const payloads: Uint8Array[] = [];
      for (let at = 0; at < awkwardStream.length; at += size) {
        payloads.push(...read(awkwardStream.subarray(at, at + size)));
      }
      expect(plain(payloads), `chunk size ${size}`).toEqual(awkwardPayloads);
    }
  });

  it("accepts the largest frame, refuses a larger one and skips empty ones", () => {
    const largest = new Uint8Array(MAX_FRAME_PAYLOAD_BYTES).fill(1);
    const tooLarge = new Uint8Array(MAX_FRAME_PAYLOAD_BYTES + 1).fill(1);
    const read = createFrameReader();
    expect(plain(read(join(frame(largest), frame(tooLarge), frame([]), frame([2]))))).toEqual([
      Array.from(largest),
      [2],
    ]);
  });
});

describe("installStreamFraming", () => {
  it("leaves a transport of another shape alone", () => {
    expect(installStreamFraming(undefined)).toBe(false);
    expect(installStreamFraming({})).toBe(false);
    expect(installStreamFraming({ socket: { push: () => true } })).toBe(false);
  });

  it("never throws into the socket's read callback", () => {
    const pushed: unknown[] = [];
    const port = { push: (chunk: unknown) => pushed.push(chunk) > 0 };
    const transport = {
      port,
      fromDeviceController: {
        enqueue: () => {
          throw new TypeError("Invalid state: Controller is already closed");
        },
      },
    };
    expect(installStreamFraming(transport)).toBe(true);
    expect(() => port.push(frame([1]))).not.toThrow();
    port.push(null);
    // The library's reader sees no bytes, but still the end of the stream.
    expect(pushed.map((chunk) => (chunk as Uint8Array | null)?.length ?? null)).toEqual([0, null]);
  });
});

describe("the real library over TCP", () => {
  let server: net.Server | undefined;

  afterEach(async () => {
    await disconnectMeshtasticDevice("framing");
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
  });

  it("still delivers messages after start bytes in a payload and a stray byte", async () => {
    let radio: net.Socket | undefined;
    server = net.createServer((socket) => {
      radio = socket;
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const handle = await connectMeshtasticDevice({
      accountId: "framing",
      transport: "tcp",
      host: "127.0.0.1",
      port: (server.address() as net.AddressInfo).port,
      tls: false,
      serialPath: "",
      baudRate: 115200,
      autoConfigure: false,
    });
    const received: string[] = [];
    handle.device.events.onMessagePacket.subscribe((packet: { data: string }) => {
      received.push(packet.data);
    });
    const text = (value: string, id: number) =>
      frame(
        toBinary(
          Mesh.FromRadioSchema,
          create(Mesh.FromRadioSchema, {
            payloadVariant: {
              case: "packet",
              value: create(Mesh.MeshPacketSchema, {
                from: 1,
                to: 0xffffffff,
                id,
                payloadVariant: {
                  case: "decoded",
                  value: create(Mesh.DataSchema, {
                    portnum: 1,
                    payload: new TextEncoder().encode(value),
                  }),
                },
              }),
            },
          }),
        ),
      );
    await vi.waitFor(() => expect(radio).toBeDefined());
    // U+0154 U+00E9 is C5 94 C3 A9 in UTF-8.
    radio!.write(text("before", 1));
    radio!.write(text("\u0154\u00e9 stays one message", 2));
    radio!.write(Uint8Array.from([0x94, 0x0a]));
    radio!.write(text("after", 3));
    await vi.waitFor(() =>
      expect(received).toEqual(["before", "\u0154\u00e9 stays one message", "after"]),
    );
  });
});
