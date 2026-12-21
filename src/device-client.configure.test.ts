import { afterEach, describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({
  state: {
    statusListeners: [] as Array<(status: number) => void>,
    configureCalls: 0,
    heartbeats: 0,
    rejectConfigure: null as ((e: Error) => void) | null,
  },
}));

vi.mock("@meshtastic/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@meshtastic/core")>();
  class FakeMeshDevice {
    events = {
      onDeviceStatus: {
        subscribe: (fn: (status: number) => void) => {
          state.statusListeners.push(fn);
          return () => {
            state.statusListeners = state.statusListeners.filter((l) => l !== fn);
          };
        },
      },
      onMyNodeInfo: { subscribe: () => () => undefined },
    };
    // Like @meshtastic/core: wantConfigId is never acknowledged, so the real
    // promise only settles at the 60 s queue timeout. Here it never settles
    // unless a test rejects it.
    configure() {
      state.configureCalls += 1;
      return new Promise<void>((_resolve, reject) => {
        state.rejectConfigure = reject;
      });
    }
    setHeartbeatInterval() {
      state.heartbeats += 1;
    }
    async disconnect() {}
  }
  return { ...actual, MeshDevice: FakeMeshDevice };
});

vi.mock("@meshtastic/transport-node", () => ({
  TransportNode: { create: vi.fn(async () => ({})) },
}));

import { Types } from "@meshtastic/core";
import { connectMeshtasticDevice, disconnectMeshtasticDevice } from "./device-client.js";

const params = {
  accountId: "acct-configure",
  transport: "tcp" as const,
  host: "192.0.2.40",
  port: 4403,
  tls: false,
  serialPath: "",
  baudRate: 115200,
  autoConfigure: false,
};

describe("configure() does not wait for the library's 60 s timeout", () => {
  afterEach(async () => {
    state.statusListeners = [];
    state.configureCalls = 0;
    state.heartbeats = 0;
    state.rejectConfigure = null;
    await disconnectMeshtasticDevice(params.accountId);
  });

  it("resolves when the radio reports the config complete", async () => {
    const handle = await connectMeshtasticDevice(params);
    const done = handle.configure();
    await Promise.resolve();
    state.statusListeners.forEach((fn) => fn(Types.DeviceStatusEnum.DeviceConfigured));
    await expect(done).resolves.toBeUndefined();
    expect(state.heartbeats).toBe(1);
    // The status listener used for the wait is released.
    expect(state.statusListeners.length).toBe(1);
  });

  it("resolves at once on abort and starts no heartbeat", async () => {
    const handle = await connectMeshtasticDevice(params);
    const controller = new AbortController();
    const done = handle.configure(controller.signal);
    controller.abort();
    await expect(done).resolves.toBeUndefined();
    expect(state.heartbeats).toBe(0);
  });

  it("does not even ask the radio when already aborted", async () => {
    const handle = await connectMeshtasticDevice(params);
    const controller = new AbortController();
    controller.abort();
    await handle.configure(controller.signal);
    expect(state.configureCalls).toBe(0);
  });

  it("rejects at once when the connection drops before the config is complete", async () => {
    const handle = await connectMeshtasticDevice(params);
    const done = handle.configure();
    await Promise.resolve();
    // The library's own configure() promise stays pending in this case.
    state.statusListeners.forEach((fn) => fn(Types.DeviceStatusEnum.DeviceDisconnected));
    await expect(done).rejects.toThrow(/disconnected during configuration/);
    expect(state.heartbeats).toBe(0);
    expect(state.statusListeners.length).toBe(1);
  });

  it("rejects when the connection was already gone before the request", async () => {
    const handle = await connectMeshtasticDevice(params);
    state.statusListeners.forEach((fn) => fn(Types.DeviceStatusEnum.DeviceDisconnected));
    await expect(handle.configure()).rejects.toThrow(/disconnected before configuration/);
    expect(state.configureCalls).toBe(0);
  });

  it("still fails the connect when configure() rejects first", async () => {
    const handle = await connectMeshtasticDevice(params);
    const done = handle.configure();
    state.rejectConfigure?.(new Error("Device connection lost"));
    await expect(done).rejects.toThrow(/connection lost/);
  });

  it("swallows a late rejection after the config completed (no unhandled rejection)", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const handle = await connectMeshtasticDevice(params);
      const done = handle.configure();
      await Promise.resolve();
      state.statusListeners.forEach((fn) => fn(Types.DeviceStatusEnum.DeviceConfigured));
      await done;
      state.rejectConfigure?.(new Error("late"));
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
