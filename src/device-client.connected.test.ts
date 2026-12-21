import { describe, expect, it, vi } from "vitest";

const { statusListeners, metadataListeners } = vi.hoisted(() => ({
  statusListeners: [] as Array<(status: number) => void>,
  metadataListeners: [] as Array<
    (meta: { from?: unknown; data?: { firmwareVersion?: unknown } }) => void
  >,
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
      onDeviceMetadataPacket: {
        subscribe: (
          fn: (meta: { from?: unknown; data?: { firmwareVersion?: unknown } }) => void,
        ) => {
          metadataListeners.push(fn);
          return () => undefined;
        },
      },
    };
    async disconnect() {}
  }
  return { ...actual, MeshDevice: FakeMeshDevice };
});

vi.mock("@meshtastic/transport-node", () => ({
  TransportNode: { create: vi.fn(async () => ({})) },
}));

import { Types } from "@meshtastic/core";
import {
  connectMeshtasticDevice,
  disconnectMeshtasticDevice,
  waitForGatewayFirmwareVersion,
} from "./device-client.js";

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

  it("records the radio firmware version from DeviceMetadata (issue #91)", async () => {
    const handle = await connectMeshtasticDevice({
      accountId: "acct-fw",
      transport: "tcp",
      host: "192.0.2.21",
      port: 4403,
      tls: false,
      serialPath: "",
      baudRate: 115200,
      autoConfigure: false,
    });
    expect(handle.firmwareVersion).toBeNull();
    const emit = (meta: { from?: unknown; data?: { firmwareVersion?: unknown } }) =>
      metadataListeners.forEach((fn) => fn(meta));
    emit({ from: 0, data: { firmwareVersion: 42 } });
    expect(handle.firmwareVersion).toBeNull();
    emit({ from: 0, data: { firmwareVersion: " 2.7.15.567b8ea " } });
    expect(handle.firmwareVersion).toBe("2.7.15.567b8ea");
    // A remote node's ADMIN_APP metadata response (from = its node number)
    // must never set the gateway radio's version.
    emit({ from: 0x1234abcd, data: { firmwareVersion: "2.4.0" } });
    expect(handle.firmwareVersion).toBe("2.7.15.567b8ea");
    // No from at all is not treated as local either.
    emit({ data: { firmwareVersion: "2.4.0" } });
    expect(handle.firmwareVersion).toBe("2.7.15.567b8ea");

    await disconnectMeshtasticDevice("acct-fw");
  });

  it("wakes DM senders waiting for the version and logs it once per connection", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const handle = await connectMeshtasticDevice({
      accountId: "acct-fw-wait",
      transport: "tcp",
      host: "192.0.2.21",
      port: 4403,
      tls: false,
      serialPath: "",
      baudRate: 115200,
      autoConfigure: false,
    });
    const waiting = waitForGatewayFirmwareVersion(handle, 60_000);
    const emit = (meta: { from?: unknown; data?: { firmwareVersion?: unknown } }) =>
      metadataListeners.forEach((fn) => fn(meta));
    // A remote node's metadata must not wake the waiter.
    emit({ from: 0x1234abcd, data: { firmwareVersion: "2.7.15" } });
    expect(handle.firmwareWaiters?.size).toBe(1);
    emit({ from: 0, data: { firmwareVersion: "2.7.26.abc" } });
    await waiting;
    expect(handle.firmwareWaiters).toBeUndefined();
    emit({ from: 0, data: { firmwareVersion: "2.7.26.abc" } });
    const lines = log.mock.calls.filter((c) =>
      String(c[0]).includes("meshtastic: gateway radio firmware 2.7.26.abc"),
    );
    expect(lines).toHaveLength(1);
    await disconnectMeshtasticDevice("acct-fw-wait");
  });

  it("stops waiting for the version after the timeout", async () => {
    const handle = { firmwareVersion: null } as { firmwareVersion: string | null; firmwareWaiters?: Set<() => void> };
    const started = Date.now();
    await waitForGatewayFirmwareVersion(handle, 20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    expect(handle.firmwareWaiters?.size ?? 0).toBe(0);
    expect(handle.firmwareVersion).toBeNull();
  });
});
