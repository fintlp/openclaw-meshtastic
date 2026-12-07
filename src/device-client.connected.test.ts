import { describe, expect, it, vi } from "vitest";

const { statusListeners } = vi.hoisted(() => ({
  statusListeners: [] as Array<(status: number) => void>,
}));

vi.mock("@meshtastic/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@meshtastic/core")>();
  class FakeMeshDevice {
    events = {
      onDeviceStatus: {
        subscribe: (fn: (status: number) => void) => {
          statusListeners.push(fn);
          return () => undefined;
        },
      },
      onMyNodeInfo: { subscribe: () => () => undefined },
    };
    async disconnect() {}
  }
  return { ...actual, MeshDevice: FakeMeshDevice };
});

vi.mock("@meshtastic/transport-node", () => ({
  TransportNode: { create: vi.fn(async () => ({})) },
}));

import { Types } from "@meshtastic/core";
import { connectMeshtasticDevice, disconnectMeshtasticDevice } from "./device-client.js";

describe("connectMeshtasticDevice connection flag", () => {
  it("tracks connected from device status events", async () => {
    const handle = await connectMeshtasticDevice({
      accountId: "acct-flag",
      transport: "tcp",
      host: "192.0.2.20",
      port: 4403,
      tls: false,
      serialPath: "",
      baudRate: 115200,
      autoConfigure: false,
    });
    expect(handle.connected).toBeFalsy();

    const emit = (status: number) => statusListeners.forEach((fn) => fn(status));
    emit(Types.DeviceStatusEnum.DeviceConfigured);
    expect(handle.connected).toBe(true);
    emit(Types.DeviceStatusEnum.DeviceDisconnected);
    expect(handle.connected).toBe(false);
    emit(Types.DeviceStatusEnum.DeviceConnected);
    expect(handle.connected).toBe(true);

    await disconnectMeshtasticDevice("acct-flag");
  });
});
