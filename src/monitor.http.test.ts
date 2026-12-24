import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetIdentityGateThrottleForTests } from "./identity-gate.js";
import { monitorMeshtasticProvider } from "./monitor.js";
import { resetNodeBookForTests } from "./node-book.js";
import { NODE_A_KEY, startHttpNode, textFrom } from "./test-fixtures/http-node.js";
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
    vi.clearAllMocks();
    resetNodeBookForTests();
    resetIdentityGateThrottleForTests();
    vi.spyOn(console, "log").mockImplementation(() => {});
    node = await startHttpNode("esp32");
  });

  afterEach(() => {
    node.close();
    vi.restoreAllMocks();
  });

  function logged(part: string): string[] {
    return vi
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .filter((line) => line.includes(part));
  }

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

  it("accepts a PKI DM of a known key and refuses a DM that only claims the number", async () => {
    const { abort, running } = start();
    // The station list with the key of node 10 comes first, as on a real node.
    await expect
      .poll(() => logged("node channels:"), { timeout: 8_000 })
      .toEqual([expect.stringContaining('0 primary ""')]);

    node.queue.push(
      textFrom(10, "forged", { id: 1 }),
      textFrom(10, "real", { id: 2, pkiEncrypted: true, publicKey: NODE_A_KEY }),
      textFrom(11, "other key", { id: 3, pkiEncrypted: true, publicKey: NODE_A_KEY }),
    );
    await expect
      .poll(() => logged("reason="), { timeout: 8_000 })
      .toEqual([
        expect.stringContaining("reason=known-key-unverified grade=psk-grade"),
        expect.stringContaining("grade=mismatch"),
      ]);
    expect(inboundMock.mock.calls.map(([call]) => call.message)).toEqual([
      expect.objectContaining({
        text: "real",
        senderIdentity: expect.objectContaining({ grade: "pki-verified" }),
      }),
    ]);
    abort.abort();
    await running;
  }, 20_000);

  it("still reports a node that stops answering", async () => {
    const { running, statuses } = start();
    await expect
      .poll(() => statuses.some((s) => s.connected === true), { timeout: 8_000 })
      .toBe(true);
    node.close();
    await expect(running).rejects.toThrow(/disconnected/);
  }, 15_000);
});
