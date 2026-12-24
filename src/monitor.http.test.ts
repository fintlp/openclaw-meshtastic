import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { monitorMeshtasticProvider } from "./monitor.js";
import { startHttpNode, textFrom } from "./test-fixtures/http-node.js";
import type { CoreConfig } from "./types.js";

// The real monitor and the real HTTP transport against a simulated node: the
// aborted first poll of the library must not end the channel at the start.

const { inboundMock } = vi.hoisted(() => ({ inboundMock: vi.fn() }));

vi.mock("./inbound.js", () => ({ handleMeshtasticInbound: inboundMock }));
vi.mock("./runtime.js", () => ({
  getMeshtasticRuntime: () => ({
    config: { current: () => ({}) },
    logging: {
      getChildLogger: () => ({ info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      shouldLogVerbose: () => false,
    },
    channel: { activity: { record: vi.fn() } },
  }),
}));

describe("monitorMeshtasticProvider over HTTP", () => {
  let node: Awaited<ReturnType<typeof startHttpNode>>;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    node = await startHttpNode("esp32");
  });

  afterEach(() => {
    node.close();
    vi.restoreAllMocks();
  });

  function start() {
    const abort = new AbortController();
    const statuses: Array<Record<string, unknown>> = [];
    const running = monitorMeshtasticProvider({
      config: {
        channels: { meshtastic: { transport: "http", host: "127.0.0.1", port: node.port } },
      } as CoreConfig,
      runtime: { log: vi.fn(), error: vi.fn() } as never,
      abortSignal: abort.signal,
      statusSink: (patch) => statuses.push(patch),
    });
    let failure: Error | undefined;
    running.catch((err: Error) => {
      failure = err;
    });
    return { abort, statuses, running, failure: () => failure };
  }

  it("stays up after the connect and hands over every waiting message", async () => {
    node.queue.push(textFrom(20, "one"), textFrom(21, "two"), textFrom(22, "three"));
    const { abort, statuses, running, failure } = start();

    await expect
      .poll(() => failure()?.message ?? inboundMock.mock.calls.length, { timeout: 8_000 })
      .toBe(3);

    expect(statuses).toContainEqual(expect.objectContaining({ connected: true }));
    expect(statuses).not.toContainEqual(expect.objectContaining({ connected: false }));
    abort.abort();
    await expect(running).resolves.toEqual({ stop: expect.any(Function) });
  }, 15_000);

  it("still reports a node that stops answering", async () => {
    const { running, statuses } = start();
    await expect
      .poll(() => statuses.some((s) => s.connected === true), { timeout: 8_000 })
      .toBe(true);
    node.close();
    await expect(running).rejects.toThrow(/disconnected/);
  }, 15_000);
});
