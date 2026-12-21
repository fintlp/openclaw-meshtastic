import { afterEach, describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({
  state: {
    configureError: null as Error | null,
    disconnects: 0,
    disconnectNever: false,
    socketDestroys: 0,
    transportDisconnects: 0,
  },
}));

vi.mock("@meshtastic/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@meshtastic/core")>();
  class FakeMeshDevice {
    constructor(public transport: unknown) {}
    events = {
      onDeviceStatus: { subscribe: () => () => undefined },
      onMyNodeInfo: { subscribe: () => () => undefined },
    };
    async configure() {
      if (state.configureError) throw state.configureError;
    }
    setHeartbeatInterval() {}
    disconnect() {
      state.disconnects += 1;
      return state.disconnectNever ? new Promise<void>(() => undefined) : Promise.resolve();
    }
  }
  return { ...actual, MeshDevice: FakeMeshDevice };
});

vi.mock("@meshtastic/transport-node", () => ({
  TransportNode: {
    create: vi.fn(async () => ({
      socket: {
        destroy: () => {
          state.socketDestroys += 1;
        },
      },
      disconnect: async () => {
        state.transportDisconnects += 1;
      },
    })),
  },
}));

import {
  connectMeshtasticDevice,
  disconnectMeshtasticDevice,
  getMeshtasticDevice,
} from "./device-client.js";

const params = {
  accountId: "acct-cleanup",
  transport: "tcp" as const,
  host: "192.0.2.30",
  port: 4403,
  tls: false,
  serialPath: "",
  baudRate: 115200,
};

describe("connectMeshtasticDevice cleanup", () => {
  afterEach(async () => {
    state.configureError = null;
    state.disconnectNever = false;
    state.disconnects = 0;
    state.socketDestroys = 0;
    state.transportDisconnects = 0;
    vi.useRealTimers();
    await disconnectMeshtasticDevice(params.accountId);
  });

  it("does not leave a handle registered when configure() fails", async () => {
    state.configureError = new Error("Device connection lost");
    await expect(connectMeshtasticDevice(params)).rejects.toThrow(/connection lost/);
    expect(getMeshtasticDevice(params.accountId)).toBeUndefined();
    expect(state.disconnects).toBe(1);
  });

  it("keeps the handle when configure() succeeds", async () => {
    const handle = await connectMeshtasticDevice(params);
    expect(getMeshtasticDevice(params.accountId)).toBe(handle);
  });

  it("a cleanup of an older connection leaves the current one alone", async () => {
    const current = await connectMeshtasticDevice(params);
    const older = { ...current } as typeof current;
    const before = state.disconnects;
    await disconnectMeshtasticDevice(params.accountId, older);
    expect(getMeshtasticDevice(params.accountId)).toBe(current);
    expect(state.disconnects).toBe(before);
    await disconnectMeshtasticDevice(params.accountId, current);
    expect(getMeshtasticDevice(params.accountId)).toBeUndefined();
    expect(state.disconnects).toBe(before + 1);
  });

  it("clears the disconnect timeout timer when disconnect resolves", async () => {
    await connectMeshtasticDevice({ ...params, autoConfigure: false });
    vi.useFakeTimers();
    await disconnectMeshtasticDevice(params.accountId);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still gives up after the disconnect timeout when the device never answers", async () => {
    await connectMeshtasticDevice({ ...params, autoConfigure: false });
    state.disconnectNever = true;
    vi.useFakeTimers();
    const done = disconnectMeshtasticDevice(params.accountId);
    expect(getMeshtasticDevice(params.accountId)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(done).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("destroys the socket when disconnect() hangs, so no stale connection stays open", async () => {
    await connectMeshtasticDevice({ ...params, autoConfigure: false });
    state.disconnectNever = true;
    vi.useFakeTimers();
    const done = disconnectMeshtasticDevice(params.accountId);
    expect(state.socketDestroys).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(state.socketDestroys).toBe(1);
    expect(state.transportDisconnects).toBe(1);
  });

  it("does not touch the socket when disconnect() finishes in time", async () => {
    await connectMeshtasticDevice({ ...params, autoConfigure: false });
    await disconnectMeshtasticDevice(params.accountId);
    expect(state.socketDestroys).toBe(0);
  });
});
