import { create, toBinary } from "@bufbuild/protobuf";
import { MeshDevice, Types } from "@meshtastic/core";
import { Mesh } from "@meshtastic/protobufs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installDeviceQueueGuard } from "./device-queue-guard.js";

const NO_RESPONSE = 8;

type Listeners = { _subscriptions: unknown[] };
type LibraryQueue = {
  getState: () => Array<{ id: number; sent: boolean }>;
  processAck: (id: number) => void;
  processError: (error: { id: number; error: number }) => void;
  ackNotifier: Listeners;
  errorNotifier: Listeners;
};

function createDevice() {
  const written: Uint8Array[] = [];
  const transport = {
    toDevice: new WritableStream<Uint8Array>({ write: (data) => void written.push(data) }),
    fromDevice: new ReadableStream<Types.DeviceOutput>({}),
    disconnect: async () => undefined,
  } as Types.Transport;
  const device = new MeshDevice(transport);
  installDeviceQueueGuard(device);
  return { device, written, queue: device.queue as unknown as LibraryQueue };
}

const packet = () =>
  toBinary(
    Mesh.ToRadioSchema,
    create(Mesh.ToRadioSchema, {
      payloadVariant: { case: "packet", value: create(Mesh.MeshPacketSchema, { id: 1 }) },
    }),
  );

describe("installDeviceQueueGuard (real @meshtastic/core queue)", () => {
  const unhandled = vi.fn();

  beforeEach(() => {
    unhandled.mockClear();
    process.on("unhandledRejection", unhandled);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.off("unhandledRejection", unhandled);
    vi.restoreAllMocks();
  });

  it("a refusal while another packet is still being written is no unhandled rejection", async () => {
    const { device, written, queue } = createDevice();
    const first = device.sendRaw(packet(), 11).then(
      () => "sent",
      (error: unknown) => error,
    );
    const second = device.sendRaw(packet(), 12).catch(() => undefined);
    await vi.waitFor(() => expect(written).toHaveLength(1), { timeout: 2_000 });
    // The radio answers before the library has written the second packet and
    // started to wait for the first one.
    queue.processError({ id: 11, error: NO_RESPONSE });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(written).toHaveLength(2), { timeout: 2_000 });
    queue.processAck(12);
    // The first sender still learns that its packet failed.
    await expect(first).resolves.not.toBe("sent");
    await second;
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("a refusal still reaches the sender", async () => {
    const { device, written, queue } = createDevice();
    const send = device.sendRaw(packet(), 21);
    await vi.waitFor(() => expect(written).toHaveLength(1), { timeout: 2_000 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    queue.processError({ id: 21, error: NO_RESPONSE });
    await expect(send).rejects.toEqual({ id: 21, error: NO_RESPONSE });
  });

  it("leaves no listeners behind for settled packets", async () => {
    const { device, queue } = createDevice();
    const count = () => [
      queue.ackNotifier._subscriptions.length,
      queue.errorNotifier._subscriptions.length,
    ];
    const before = count();
    const sends = [31, 32, 33].map((id) => device.sendRaw(packet(), id));
    expect(count()).toEqual(before.map((n) => n + 3));
    await vi.waitFor(() => expect(queue.getState().every((item) => item.sent)).toBe(true), {
      timeout: 3_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    [31, 32, 33].forEach((id) => queue.processAck(id));
    await Promise.all(sends);
    expect(count()).toEqual(before);
  });

  it("swallows failures of the library's file transfer handler", async () => {
    const { device } = createDevice();
    const xModem = device.xModem as unknown as {
      sendRaw: () => Promise<number>;
      handlePacket: (packet: unknown) => Promise<unknown>;
    };
    xModem.sendRaw = () => Promise.reject(new Error("timeout"));
    await expect(
      xModem.handlePacket({ control: 1, seq: 1, crc16: 7, buffer: new Uint8Array([1]) }),
    ).resolves.toBeUndefined();
  });

  it("accepts a device without the library's queue", () => {
    expect(() => installDeviceQueueGuard({} as MeshDevice)).not.toThrow();
  });
});
