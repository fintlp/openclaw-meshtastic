import { afterEach, describe, expect, it, vi } from "vitest";
import {
  installHttpTransportReader,
  MAX_FROMRADIO_RESPONSE_BYTES,
  readFromRadioBody,
} from "./device-client.js";

function streamOf(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(chunks[i++]!);
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

/** An endless body: every pull yields another chunk, counting what was pulled. */
function endlessStream(chunkSize: number, counter: { pulled: number; cancelled: boolean }) {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      counter.pulled += chunkSize;
      controller.enqueue(new Uint8Array(chunkSize));
    },
    cancel() {
      counter.cancelled = true;
    },
  });
}

describe("readFromRadioBody", () => {
  it("returns a normal reply unchanged", async () => {
    const body = new Uint8Array([1, 2, 3, 4]);
    const out = await readFromRadioBody(new Response(body));
    expect(Array.from(out)).toEqual([1, 2, 3, 4]);
  });

  it("joins a reply that arrives in several chunks", async () => {
    const res = new Response(streamOf([new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5])]));
    const out = await readFromRadioBody(res);
    expect(Array.from(out)).toEqual([1, 2, 3, 4, 5]);
  });

  it("returns an empty array for an empty reply", async () => {
    expect((await readFromRadioBody(new Response(null))).byteLength).toBe(0);
    expect((await readFromRadioBody(new Response(new Uint8Array(0)))).byteLength).toBe(0);
  });

  it("accepts a reply of exactly the limit", async () => {
    const out = await readFromRadioBody(new Response(new Uint8Array(64)), 64);
    expect(out.byteLength).toBe(64);
  });

  it("refuses early on a Content-Length above the limit, without reading the body", async () => {
    const counter = { pulled: 0, cancelled: false };
    const body = endlessStream(16, counter);
    const res = new Response(body, { headers: { "content-length": String(65) } });
    await expect(readFromRadioBody(res, 64)).rejects.toThrow(/too large/);
    expect(counter.cancelled).toBe(true);
    expect(counter.pulled).toBeLessThanOrEqual(16);
  });

  it("stops an endless reply without Content-Length just past the limit", async () => {
    const counter = { pulled: 0, cancelled: false };
    const res = new Response(endlessStream(1024, counter));
    await expect(readFromRadioBody(res, 10 * 1024)).rejects.toThrow(/too large/);
    expect(counter.cancelled).toBe(true);
    // Reads stop within a chunk or two of the limit (stream high-water mark).
    expect(counter.pulled).toBeLessThanOrEqual(13 * 1024);
  });

  it("stops a reply whose Content-Length understates the real size", async () => {
    const counter = { pulled: 0, cancelled: false };
    const res = new Response(endlessStream(1024, counter), { headers: { "content-length": "10" } });
    await expect(readFromRadioBody(res, 4096)).rejects.toThrow(/too large/);
    expect(counter.cancelled).toBe(true);
  });

  it("uses a 1 MiB default limit", () => {
    expect(MAX_FROMRADIO_RESPONSE_BYTES).toBe(1024 * 1024);
  });
});

describe("installHttpTransportReader", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function fakeTransport() {
    const enqueued: Array<{ type: string; data: Uint8Array }> = [];
    const statuses: unknown[] = [];
    const firstRead = new AbortController();
    const transport = {
      url: "http://192.0.2.10:4433",
      closingByUser: false,
      inflightReadController: firstRead as AbortController | undefined,
      fromDeviceController: { enqueue: (o: { type: string; data: Uint8Array }) => enqueued.push(o) },
      emitStatus: (s: unknown) => statuses.push(s),
      readFromRadio: async () => undefined,
    };
    return { transport, enqueued, statuses, firstRead };
  }

  it("aborts the library's first unlimited read", () => {
    const { transport, firstRead } = fakeTransport();
    installHttpTransportReader(transport as never);
    expect(firstRead.signal.aborted).toBe(true);
  });

  it("asks for one message per request until the node has none left", async () => {
    const { transport, enqueued } = fakeTransport();
    const replies = [[7, 8, 9], [10], []];
    const fetchMock = vi.fn(async (_url: string) => new Response(new Uint8Array(replies.shift()!)));
    vi.stubGlobal("fetch", fetchMock);
    installHttpTransportReader(transport as never);
    await transport.readFromRadio();
    expect(enqueued.map((o) => Array.from(o.data))).toEqual([[7, 8, 9], [10]]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [url] of fetchMock.mock.calls) {
      expect(url).toBe("http://192.0.2.10:4433/api/v1/fromradio?all=false");
    }
    expect(transport.inflightReadController).toBeUndefined();
  });

  it("stops between two requests when the transport is closed", async () => {
    const { transport, enqueued } = fakeTransport();
    const fetchMock = vi.fn(async () => {
      transport.closingByUser = true;
      return new Response(new Uint8Array([1]));
    });
    vi.stubGlobal("fetch", fetchMock);
    installHttpTransportReader(transport as never);
    await transport.readFromRadio();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(enqueued).toHaveLength(1);
  });

  it("refuses an oversized reply: throws, enqueues nothing, clears the in-flight read", async () => {
    const { transport, enqueued } = fakeTransport();
    const counter = { pulled: 0, cancelled: false };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(endlessStream(64 * 1024, counter))),
    );
    installHttpTransportReader(transport as never);
    await expect(transport.readFromRadio()).rejects.toThrow(/too large/);
    expect(enqueued).toHaveLength(0);
    expect(counter.cancelled).toBe(true);
    expect(counter.pulled).toBeLessThanOrEqual(MAX_FROMRADIO_RESPONSE_BYTES + 3 * 64 * 1024);
    expect(transport.inflightReadController).toBeUndefined();
  });
});
