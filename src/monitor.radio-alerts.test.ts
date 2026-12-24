import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monitorMeshtasticProvider } from "./monitor.js";
import { getRadioAlertFeedPath, setRadioAlertsDirForTests } from "./radio-alerts.js";
import type { CoreConfig } from "./types.js";

// Radio warnings: the monitor starts the check only when it is switched on, and
// stops it with the account. What is judged how is tested in radio-alerts.test.ts.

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

describe("monitorMeshtasticProvider radio warnings", () => {
  let dir: string;

  beforeEach(() => {
    vi.clearAllMocks();
    dir = mkdtempSync(join(tmpdir(), "mt-radio-alerts-monitor-"));
    setRadioAlertsDirForTests(dir);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    getMeshtasticRuntimeMock.mockReturnValue(createRuntime());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    setRadioAlertsDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  });

  async function run(radioAlerts: Record<string, unknown>) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    resolveMeshtasticAccountMock.mockReturnValue(createResolvedAccount({ linkWatchdogSeconds: 0, radioAlerts }));
    const { handle, subs } = createHandle();
    connectMeshtasticDeviceMock.mockResolvedValue(handle);
    const abortController = new AbortController();
    const monitorPromise = monitorMeshtasticProvider({
      config: { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig,
      runtime: { log: vi.fn(), error: vi.fn() } as never,
      abortSignal: abortController.signal,
    });
    await vi.waitFor(() => {
      expect(subs.onFromRadio).toHaveLength(1);
    });
    await vi.advanceTimersByTimeAsync(2 * 3_600_000);
    abortController.abort();
    await monitorPromise;
  }

  const watch = { quietHours: 1, watchNodes: [{ id: "!0a0b0c0d", label: "Hilltop" }] };

  it("writes a warning while the account runs and stops with it", async () => {
    await run({ enabled: true, ...watch });
    expect(vi.getTimerCount()).toBe(0);
    const lines = readFileSync(getRadioAlertFeedPath(), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ kind: "quiet", state: "raised", nodeId: "!0a0b0c0d" });
  });

  it("does nothing by default", async () => {
    await run(watch);
    expect(existsSync(getRadioAlertFeedPath())).toBe(false);
  });
});
