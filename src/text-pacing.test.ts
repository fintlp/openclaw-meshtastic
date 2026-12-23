import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSendRateLimitState } from "./rate-limit.js";
import { sendMessageMeshtastic } from "./send.js";
import { decodeToRadioDm } from "./test-fixtures/raw-dm.js";
import { setTextSpacingForTests } from "./text-pacing.js";
import type { CoreConfig } from "./types.js";

const RATE_LIMIT_EXCEEDED = 38;
const NO_RESPONSE = 8;

/** A radio that takes one text every 2 s and ACKs at once, like firmware 2.7.4 and newer on a fast link. */
function createRadio(opts: { refuse?: (attempt: number) => number | undefined } = {}) {
  const aired: Array<{ at: number; text: string; id: number }> = [];
  let attempts = 0;
  let last = Number.NEGATIVE_INFINITY;
  const accept = (text: string, id: number) => {
    attempts += 1;
    const forced = opts.refuse?.(attempts);
    if (forced !== undefined || performance.now() - last < 2_000) {
      return Promise.reject({ id, error: forced ?? RATE_LIMIT_EXCEEDED });
    }
    last = performance.now();
    aired.push({ at: last, text, id });
    return Promise.resolve(id);
  };
  const handle = {
    accountId: "default",
    myNodeNum: 123,
    firmwareVersion: "2.8.3.65961e2",
    device: {
      sendText: (text: string) => accept(text, 9_000 + attempts),
      sendRaw: (bytes: Uint8Array) => {
        const dm = decodeToRadioDm(bytes);
        return accept(dm.text, dm.id);
      },
      queue: { getState: () => [] },
    },
  };
  return { handle, aired, attempts: () => attempts };
}

const cfg = {
  channels: { meshtastic: { host: "192.0.2.10", groupTransmit: true, textChunkLimit: 50 } },
} as unknown as CoreConfig;

function send(radio: ReturnType<typeof createRadio>, to: string, text: string) {
  return sendMessageMeshtastic(to, text, { cfg, deviceHandle: radio.handle as never });
}

describe("spacing between texts on one radio connection", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    setTextSpacingForTests();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearSendRateLimitState();
  });

  it("sends every part of a long DM when the ACKs come back at once", async () => {
    const radio = createRadio();
    const done = send(radio, "!00000007", "word ".repeat(28).trim());
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(radio.aired).toHaveLength(3);
    expect(radio.attempts()).toBe(3);
    expect(radio.aired.map((part) => part.text).join(" ")).toBe("word ".repeat(28).trim());
  });

  it("sends a single text without a delay", async () => {
    const radio = createRadio();
    await send(radio, "!00000007", "hello");
    expect(radio.aired).toHaveLength(1);
  });

  it("spaces answers to different nodes and channels that go out together", async () => {
    const radio = createRadio();
    const done = Promise.all([
      send(radio, "!00000007", "one"),
      send(radio, "!00000008", "two"),
      send(radio, "channel:0", "three"),
    ]);
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(radio.aired.map((part) => part.text).sort()).toEqual(["one", "three", "two"]);
    expect(radio.attempts()).toBe(3);
  });

  it("does not make one radio wait for another", async () => {
    const [a, b] = [createRadio(), createRadio()];
    await Promise.all([send(a, "!00000007", "one"), send(b, "!00000007", "two")]);
    expect(a.aired).toHaveLength(1);
    expect(b.aired).toHaveLength(1);
  });

  it("retries once, as a new packet, when the radio still refuses for its limit", async () => {
    const radio = createRadio({ refuse: (n) => (n === 1 ? RATE_LIMIT_EXCEEDED : undefined) });
    const done = send(radio, "!00000007", "hello");
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(radio.attempts()).toBe(2);
    expect(radio.aired).toHaveLength(1);
  });

  it("gives up after the second rate limit refusal and never retries other errors", async () => {
    const limited = createRadio({ refuse: () => RATE_LIMIT_EXCEEDED });
    const first = expect(send(limited, "!00000007", "hello")).rejects.toThrow(/RATE_LIMIT_EXCEEDED/);
    await vi.advanceTimersByTimeAsync(5_000);
    await first;
    expect(limited.attempts()).toBe(2);

    const failing = createRadio({ refuse: () => NO_RESPONSE });
    await expect(send(failing, "!00000007", "hello")).rejects.toThrow(/NO_RESPONSE/);
    expect(failing.attempts()).toBe(1);
  });
});
