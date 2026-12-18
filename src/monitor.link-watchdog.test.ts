import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Types } from "@meshtastic/core";
import { monitorMeshtasticProvider } from "./monitor.js";
import type { CoreConfig } from "./types.js";

// Link watchdog: a connection that stays open while the radio sends nothing
// must end the monitor (reject) after linkWatchdogSeconds, so the host
// restarts the account. Any frame from the radio keeps the link alive.

const {
  connectMeshtasticDeviceMock,
  disconnectMeshtasticDeviceMock,
  resolveMeshtasticAccountMock,
  getMeshtasticRuntimeMock,
} = vi.hoisted(() => ({
  connectMeshtasticDeviceMock: vi.fn(),
  disconnectMeshtasticDeviceMock: vi.fn(),
  resolveMeshtasticAccountMock: vi.fn(),
  getMeshtasticRuntimeMock: vi.fn(),
}));

vi.mock("./accounts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./accounts.js")>();
  return { ...actual, resolveMeshtasticAccount: resolveMeshtasticAccountMock };
});

vi.mock("./device-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-client.js")>();
  return {
    ...actual,
    connectMeshtasticDevice: connectMeshtasticDeviceMock,
    disconnectMeshtasticDevice: disconnectMeshtasticDeviceMock,
  };
});

vi.mock("./runtime.js", () => ({ getMeshtasticRuntime: getMeshtasticRuntimeMock }));
vi.mock("./inbound.js", () => ({ handleMeshtasticInbound: vi.fn() }));

function createRuntime() {
  return {
    config: {
      current: () => ({ channels: { meshtastic: { host: "192.0.2.10" } } }),
    },
    logging: {
      getChildLogger: () => ({ info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      shouldLogVerbose: () => false,
    },
    channel: { activity: { record: vi.fn() } },
  };
}

function createResolvedAccount(extra: Record<string, unknown> = {}) {
  return {
    accountId: "default",
    enabled: true,
    configured: true,
    transport: "tcp" as const,
    host: "192.0.2.10",
    port: 4403,
    config: {
      dmPolicy: "pairing",
      allowFrom: [],
      groupPolicy: "disabled",
      channels: [0],
      logInboundMessageContent: false,
      ...extra,
    },
  };
}

type Subscriber = (...args: never[]) => void;

function createHandle() {
  const subs: Record<string, Subscriber[]> = {
    onChannelPacket: [],
    onMeshPacket: [],
    onMessagePacket: [],
    onDeviceStatus: [],
    onFromRadio: [],
  };
  const subscribeFor = (name: keyof typeof subs) =>
    vi.fn((fn: Subscriber) => {
      subs[name].push(fn);
      return () => {};
    });
  const handle = {
    accountId: "default",
    myNodeNum: 123,
    configure: vi.fn().mockResolvedValue(undefined),
    device: {
      events: {
        onChannelPacket: { subscribe: subscribeFor("onChannelPacket") },
        onMeshPacket: { subscribe: subscribeFor("onMeshPacket") },
        onMessagePacket: { subscribe: subscribeFor("onMessagePacket") },
        onDeviceStatus: { subscribe: subscribeFor("onDeviceStatus") },
        onFromRadio: { subscribe: subscribeFor("onFromRadio") },
      },
    },
  };
  return { handle, subs };
}


/** Settles the promise state without real waiting (fake timers are on). */
async function stateOf(promise: Promise<unknown>): Promise<string> {
  let state = "pending";
  promise.then(
    () => {
      state = "resolved";
    },
    (err) => {
      state = `rejected:${(err as Error).message}`;
    },
  );
  for (let i = 0; i < 20; i += 1) {
    await Promise.resolve();
  }
  return state;
}

describe("monitorMeshtasticProvider link watchdog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    getMeshtasticRuntimeMock.mockReturnValue(createRuntime());
    resolveMeshtasticAccountMock.mockReturnValue(createResolvedAccount());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function startMonitor(configure?: () => Promise<void>, waitConnected = true) {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { handle, subs } = createHandle();
    if (configure) {
      handle.configure.mockImplementation(configure);
    }
    connectMeshtasticDeviceMock.mockResolvedValue(handle);
    const abortController = new AbortController();
    const statusPatches: Array<Record<string, unknown>> = [];
    const monitorPromise = monitorMeshtasticProvider({
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: { log: vi.fn(), error: vi.fn() } as never,
      abortSignal: abortController.signal,
      statusSink: (patch) => statusPatches.push(patch),
    });
    monitorPromise.catch(() => undefined);
    await vi.waitFor(() => {
      expect(handle.configure).toHaveBeenCalled();
    });
    if (waitConnected) {
      await vi.waitFor(() => {
        expect(subs.onFromRadio).toHaveLength(1);
      });
    }
    const frame = () => {
      for (const fn of subs.onFromRadio) {
        (fn as (frame: unknown) => void)({ payloadVariant: { case: "queueStatus" } });
      }
    };
    return { subs, abortController, monitorPromise, statusPatches, frame, logSpy };
  }

  it("rejects after the default 300 s without any frame", async () => {
    const { monitorPromise, logSpy } = await startMonitor();
    vi.advanceTimersByTime(270_000);
    expect(await stateOf(monitorPromise)).toBe("pending");
    vi.advanceTimersByTime(30_000);
    expect(await stateOf(monitorPromise)).toMatch(/^rejected:Meshtastic link silent for 300 s/);
    expect(disconnectMeshtasticDeviceMock).toHaveBeenCalledWith("default", expect.anything());
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes("no data from the radio for 300 s"))).toBe(true);
  });

  it("frames from the radio keep the link alive", async () => {
    const { monitorPromise, frame } = await startMonitor();
    for (let i = 0; i < 20; i += 1) {
      vi.advanceTimersByTime(30_000);
      frame();
    }
    expect(await stateOf(monitorPromise)).toBe("pending");
    expect(disconnectMeshtasticDeviceMock).not.toHaveBeenCalled();
    // The check runs every 30 s, so the trip lands 300 to 330 s after the last frame.
    vi.advanceTimersByTime(330_000);
    expect(await stateOf(monitorPromise)).toMatch(/^rejected:Meshtastic link silent/);
  });

  it("reports frames as transport activity at most every 30 s", async () => {
    const { frame, statusPatches } = await startMonitor();
    const before = statusPatches.length;
    frame();
    frame();
    frame();
    const activity = statusPatches.slice(before).filter((p) => "lastTransportActivityAt" in p);
    expect(activity).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    frame();
    expect(statusPatches.slice(before).filter((p) => "lastTransportActivityAt" in p)).toHaveLength(2);
  });

  it("honours a custom value and 0 turns it off", async () => {
    resolveMeshtasticAccountMock.mockReturnValue(createResolvedAccount({ linkWatchdogSeconds: 0 }));
    const { monitorPromise } = await startMonitor();
    vi.advanceTimersByTime(3_600_000);
    expect(await stateOf(monitorPromise)).toBe("pending");
    expect(disconnectMeshtasticDeviceMock).not.toHaveBeenCalled();
  });

  it("uses linkWatchdogSeconds from the account", async () => {
    resolveMeshtasticAccountMock.mockReturnValue(createResolvedAccount({ linkWatchdogSeconds: 90 }));
    const { monitorPromise } = await startMonitor();
    vi.advanceTimersByTime(60_000);
    expect(await stateOf(monitorPromise)).toBe("pending");
    vi.advanceTimersByTime(30_000);
    expect(await stateOf(monitorPromise)).toMatch(/^rejected:Meshtastic link silent for 90 s/);
  });

  it("a stop wins: abort resolves and no later trip", async () => {
    const { monitorPromise, abortController } = await startMonitor();
    abortController.abort();
    expect(await stateOf(monitorPromise)).toBe("resolved");
    // The watchdog interval is gone, not only muted by the settled guard.
    expect(vi.getTimerCount()).toBe(0);
    const calls = disconnectMeshtasticDeviceMock.mock.calls.length;
    vi.advanceTimersByTime(3_600_000);
    expect(disconnectMeshtasticDeviceMock.mock.calls.length).toBe(calls);
  });

  it("still reconnects when the log line throws", async () => {
    const { monitorPromise, logSpy } = await startMonitor();
    logSpy.mockImplementation((line: unknown) => {
      if (String(line).includes("no data from the radio")) throw new Error("log sink broken");
    });
    vi.advanceTimersByTime(300_000);
    expect(await stateOf(monitorPromise)).toMatch(/^rejected:Meshtastic link silent for 300 s/);
    expect(disconnectMeshtasticDeviceMock).toHaveBeenCalledWith("default", expect.anything());
  });

  it("a throw later in startup releases the watchdog and only its own connection", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { handle } = createHandle();
    connectMeshtasticDeviceMock.mockResolvedValue(handle);
    const brokenStore = {
      sweepStale: () => {
        throw new Error("SQLITE_BUSY");
      },
    } as never;
    const monitorPromise = monitorMeshtasticProvider({
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: { log: vi.fn(), error: vi.fn() } as never,
      abortSignal: new AbortController().signal,
      durability: brokenStore,
    });
    monitorPromise.catch(() => undefined);
    await vi.waitFor(async () => {
      expect(await stateOf(monitorPromise)).toBe("rejected:SQLITE_BUSY");
    });
    expect(disconnectMeshtasticDeviceMock).toHaveBeenCalledTimes(1);
    expect(disconnectMeshtasticDeviceMock).toHaveBeenCalledWith("default", handle);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(3_600_000);
    expect(disconnectMeshtasticDeviceMock).toHaveBeenCalledTimes(1);
  });

  it("does not run while configure() is still pending", async () => {
    let finish: () => void = () => {};
    const { monitorPromise, subs } = await startMonitor(
      () => new Promise<void>((resolve) => (finish = resolve)),
      false,
    );
    vi.advanceTimersByTime(3_600_000);
    expect(await stateOf(monitorPromise)).toBe("pending");
    expect(subs.onFromRadio).toHaveLength(0);
    expect(disconnectMeshtasticDeviceMock).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => {
      expect(subs.onFromRadio).toHaveLength(1);
    });
  });
});
