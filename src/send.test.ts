import { afterEach, describe, expect, it, vi } from "vitest";
import { clearOutboundEchoCache, isOutboundEcho } from "./echo-dedupe.js";
import { clearAirtimeState } from "./airtime.js";
import { clearSendRateLimitState } from "./rate-limit.js";
import { chunkUtf8, sendMessageMeshtastic, sendTextWithoutBlockingForAck } from "./send.js";
import { UNICODE_CORPUS } from "./test-fixtures/unicode-corpus.js";
import type { CoreConfig } from "./types.js";
import { rawSendVia } from "./test-fixtures/raw-dm.js";

const { connectMeshtasticDeviceMock, getMeshtasticDeviceMock } = vi.hoisted(() => ({
  connectMeshtasticDeviceMock: vi.fn(),
  getMeshtasticDeviceMock: vi.fn(),
}));

vi.mock("./device-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-client.js")>();
  return {
    ...actual,
    connectMeshtasticDevice: connectMeshtasticDeviceMock,
    getMeshtasticDevice: getMeshtasticDeviceMock,
  };
});

function createConfig(overrides?: Record<string, unknown>): CoreConfig {
  return {
    channels: {
      meshtastic: {
        host: "192.168.1.10",
        port: 4433,
        ...overrides,
      },
    },
  } as CoreConfig;
}

describe("sendMessageMeshtastic", () => {
  afterEach(() => {
    clearOutboundEchoCache();
    vi.clearAllMocks();
    clearSendRateLimitState();
  });

  it("does not block on Meshtastic routing ACK when HTTP send is queued", async () => {
    const sendText = vi.fn(() => new Promise<number>(() => undefined));
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: {
        sendText,
        sendRaw: rawSendVia(sendText),
        queue: {
          getState: () => [{ id: 77, added: new Date() }],
        },
      },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    const result = await sendMessageMeshtastic("channel:3", "hello mesh", {
      cfg: createConfig({ groupTransmit: true }),
      ackWaitMs: 1,
    });

    expect(sendText).toHaveBeenCalledWith("hello mesh", "broadcast", true, 3, undefined);
    expect(result.messageId).toBe("77");
    expect(result.target).toBe("channel:3");
  });

  it("rejects group targets by default to preserve LoRa airtime", async () => {
    const sendText = vi.fn(async () => 101);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        sendMessageMeshtastic("channel:0", "broadcast forbidden", {
          cfg: createConfig(),
        }),
      ).rejects.toThrow(/receive-only/);

      await expect(
        sendMessageMeshtastic("broadcast", "broadcast forbidden", {
          cfg: createConfig(),
        }),
      ).rejects.toThrow(/receive-only/);

      expect(sendText).not.toHaveBeenCalled();
      // Both refusals go through the group guard and log one line each (#21):
      // "channel:0" directly, and "broadcast" because it is a channel-scoped
      // target, not the reserved ^all/!ffffffff broadcast address.
      expect(warn).toHaveBeenCalledTimes(2);
      for (const call of warn.mock.calls) {
        expect(String(call[0])).toContain("group send refused");
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects group targets when groupTransmit is explicitly false", async () => {
    const sendText = vi.fn(async () => 101);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        sendMessageMeshtastic("channel:0", "broadcast forbidden", {
          cfg: createConfig({ groupTransmit: false }),
        }),
      ).rejects.toThrow(/receive-only/);

      expect(sendText).not.toHaveBeenCalled();
      // One log line per refusal (issue #21).
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("group send refused");
    } finally {
      warn.mockRestore();
    }
  });

  it("transmits to group targets when groupTransmit is opted in", async () => {
    const sendText = vi.fn(async () => 42);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    const result = await sendMessageMeshtastic("channel:0", "fleet update", {
      cfg: createConfig({ groupTransmit: true }),
      ackWaitMs: 50,
    });

    expect(sendText).toHaveBeenCalledWith("fleet update", "broadcast", true, 0, undefined);
    expect(result.target).toBe("channel:0");
  });

  it("refuses DMs once the rolling rate-limit budget is exhausted", async () => {
    const sendText = vi.fn(async () => 42);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const cfg = createConfig({ sendRateLimit: { maxSends: 2, windowMs: 60_000 } });

    await sendMessageMeshtastic("!00000002", "one", { cfg });
    await sendMessageMeshtastic("!00000002", "two", { cfg });
    expect(sendText).toHaveBeenCalledTimes(2);

    await expect(sendMessageMeshtastic("!00000002", "three", { cfg })).rejects.toThrow(
      /rate limit/,
    );
    expect(sendText).toHaveBeenCalledTimes(2);
  });

  it("refuses a message whole once the airtime budget is spent, before touching the radio", async () => {
    clearAirtimeState();
    const sendText = vi.fn(async () => 42);
    // DMs leave through sendRaw as PKI frames since #91; the shim forwards to sendText.
    const sendRaw = rawSendVia(sendText);
    getMeshtasticDeviceMock.mockReturnValue({
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw },
    });
    // 0.1% of 10 minutes = 600 ms: one short LongFast packet (~0.6 s with overhead) does not fit twice.
    const cfg = createConfig({
      airtimeBudget: { dutyCyclePercent: 0.1, windowMs: 600_000 },
      sendRateLimit: { maxSends: 100 },
    });

    await sendMessageMeshtastic("!00000002", "hi", { cfg });
    await expect(sendMessageMeshtastic("!00000002", "again", { cfg })).rejects.toThrow(/airtime budget reached/);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendRaw).toHaveBeenCalledTimes(1);
    expect(sendRaw.frames[0]!.pkiEncrypted).toBe(true);
    clearAirtimeState();
  });

  it("caps opted-in group sends at the stricter group budget while DMs still pass", async () => {
    const sendText = vi.fn(async () => 42);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const cfg = createConfig({
      groupTransmit: true,
      sendRateLimit: { maxSends: 5, groupMaxSends: 1, windowMs: 60_000 },
    });

    await sendMessageMeshtastic("channel:0", "fleet one", { cfg });
    await expect(sendMessageMeshtastic("channel:0", "fleet two", { cfg })).rejects.toThrow(
      /rate limit/,
    );
    await sendMessageMeshtastic("!00000002", "dm still fine", { cfg });
    expect(sendText).toHaveBeenCalledTimes(2);
  });

  it("uses the packet queued by sendText when ACK does not resolve", async () => {
    const queued: Array<{ id: number; added: Date }> = [];
    const sendText = vi.fn(() => {
      queued.push({ id: 88, added: new Date() });
      return new Promise<number>(() => undefined);
    });
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: {
        sendText,
        sendRaw: rawSendVia(sendText),
        queue: {
          getState: () => queued,
        },
      },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    const result = await sendMessageMeshtastic("channel:3", "queued mesh", {
      cfg: createConfig({ groupTransmit: true }),
      ackWaitMs: 1,
    });

    expect(result.messageId).toBe("88");
  });

  it("uses the ACK packet id when Meshtastic resolves quickly", async () => {
    const sendText = vi.fn(async () => 99);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: {
        sendText,
        sendRaw: rawSendVia(sendText),
        queue: {
          getState: () => [{ id: 77, added: new Date() }],
        },
      },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    const result = await sendMessageMeshtastic("!00000002", "hello dm", {
      cfg: createConfig(),
      ackWaitMs: 50,
    });

    expect(sendText).toHaveBeenCalledWith("hello dm", 2, true, undefined, undefined);
    expect(result.messageId).toBe("99");
    expect(result.target).toBe("!00000002");
  });

  it("logs one INFO line on a successful DM send, with target and char count but never the body (#24)", async () => {
    const sendText = vi.fn(async () => 99);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const body = "hello dm body that must stay out of the logs";
      const result = await sendMessageMeshtastic("!00000002", body, {
        cfg: createConfig(),
        ackWaitMs: 50,
      });

      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(line).toBe(
        `[default] outbound dm to !00000002 id=${result.messageId} (${body.length} chars)`,
      );
      expect(line).not.toContain(body);
    } finally {
      log.mockRestore();
    }
  });

  it("logs one INFO line on a successful opted-in group send, without the body (#24)", async () => {
    const sendText = vi.fn(async () => 101);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const body = "fleet update body that must stay out of the logs";
      const result = await sendMessageMeshtastic("channel:0", body, {
        cfg: createConfig({ groupTransmit: true }),
        ackWaitMs: 50,
      });

      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(line).toBe(
        `[default] outbound group to channel:0 id=${result.messageId} (${body.length} chars)`,
      );
      expect(line).not.toContain(body);
    } finally {
      log.mockRestore();
    }
  });

  it("logs no outbound line when a send is refused before airing (#24)", async () => {
    const sendText = vi.fn(async () => 101);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await expect(
        sendMessageMeshtastic("channel:0", "never aired", { cfg: createConfig() }),
      ).rejects.toThrow(/receive-only/);

      expect(sendText).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      warn.mockRestore();
    }
  });

  it("logs exactly one INFO line for a multi-chunk send — once per message, never per chunk (#24)", async () => {
    const sendText = vi.fn(async () => 99);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // 329 bytes at the default 200-byte chunk limit forces >=2 chunks.
      const body = "multi-chunk body word ".repeat(15).trim();
      const chunkCount = chunkUtf8(body, 200).length;
      expect(chunkCount).toBeGreaterThanOrEqual(2);
      const result = await sendMessageMeshtastic("!00000002", body, {
        cfg: createConfig(),
        ackWaitMs: 50,
      });

      expect(sendText).toHaveBeenCalledTimes(chunkCount);
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(line).toBe(
        `[default] outbound dm to !00000002 id=${result.messageId} (${body.length} chars)`,
      );
      expect(line).not.toContain(body);
    } finally {
      log.mockRestore();
    }
  });

  it("logs one PARTIAL INFO line and rethrows when a chunk fails after earlier chunks aired (#24)", async () => {
    let calls = 0;
    const sendText = vi.fn(async () => {
      calls += 1;
      if (calls === 2) {
        throw new Error("radio write failed");
      }
      return 100 + calls;
    });
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // 344 bytes forces >=2 chunks; the second chunk send fails.
      const body = "partial send body word ".repeat(15).trim();
      const totalChunks = chunkUtf8(body, 200).length;
      expect(totalChunks).toBeGreaterThanOrEqual(2);

      await expect(
        sendMessageMeshtastic("!00000002", body, {
          cfg: createConfig(),
          ackWaitMs: 50,
        }),
      ).rejects.toThrow(/radio write failed/);

      expect(sendText).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(line).toBe(
        `[default] outbound dm to !00000002 PARTIAL (1/${totalChunks} chunks aired before failure)`,
      );
      expect(line).not.toContain(body);
    } finally {
      log.mockRestore();
    }
  });

  it("logs nothing when the first chunk fails — zero chunks aired (#24)", async () => {
    const sendText = vi.fn(async () => {
      throw new Error("radio dead");
    });
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const body = "first chunk failure body ".repeat(15).trim();
      expect(chunkUtf8(body, 200).length).toBeGreaterThanOrEqual(2);

      await expect(
        sendMessageMeshtastic("!00000002", body, {
          cfg: createConfig(),
          ackWaitMs: 50,
        }),
      ).rejects.toThrow(/radio dead/);

      expect(sendText).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("logs one PARTIAL INFO line on a group send when a later chunk fails after earlier chunks aired (#24)", async () => {
    let calls = 0;
    const sendText = vi.fn(async () => {
      calls += 1;
      if (calls === 2) {
        throw new Error("radio write failed");
      }
      return 200 + calls;
    });
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // 344 bytes forces >=2 chunks; the second chunk send fails.
      const body = "group partial body word ".repeat(15).trim();
      const totalChunks = chunkUtf8(body, 200).length;
      expect(totalChunks).toBeGreaterThanOrEqual(2);

      await expect(
        sendMessageMeshtastic("channel:0", body, {
          cfg: createConfig({ groupTransmit: true }),
          ackWaitMs: 50,
        }),
      ).rejects.toThrow(/radio write failed/);

      expect(sendText).toHaveBeenCalledTimes(2);
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(line).toBe(
        `[default] outbound group to channel:0 PARTIAL (1/${totalChunks} chunks aired before failure)`,
      );
      expect(line).not.toContain(body);
    } finally {
      log.mockRestore();
    }
  });

  it("logs nothing when the first group chunk fails — zero chunks aired (#24)", async () => {
    const sendText = vi.fn(async () => {
      throw new Error("radio dead");
    });
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const body = "group first chunk failure ".repeat(15).trim();
      expect(chunkUtf8(body, 200).length).toBeGreaterThanOrEqual(2);

      await expect(
        sendMessageMeshtastic("channel:0", body, {
          cfg: createConfig({ groupTransmit: true }),
          ackWaitMs: 50,
        }),
      ).rejects.toThrow(/radio dead/);

      expect(sendText).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("logs the trimmed char count when the body has leading/trailing whitespace (#24)", async () => {
    const sendText = vi.fn(async () => 99);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const trimmed = "hello trimmed body";
      const body = `   ${trimmed}   `;
      const result = await sendMessageMeshtastic("!00000002", body, {
        cfg: createConfig(),
        ackWaitMs: 50,
      });

      expect(sendText).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(line).toBe(
        `[default] outbound dm to !00000002 id=${result.messageId} (${trimmed.length} chars)`,
      );
      expect(line).not.toContain(trimmed);
    } finally {
      log.mockRestore();
    }
  });

  it("does not split surrogate pairs when chunking text", async () => {
    const sendText = vi.fn(async () => 101);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: {
        sendText,
        sendRaw: rawSendVia(sendText),
        queue: {
          getState: () => [{ id: 101, added: new Date() }],
        },
      },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    // Issue #17: textChunkLimit is now in BYTES. An emoji is 4 UTF-8 bytes,
    // so a limit of 8 fits exactly two — and a chunk boundary must never land
    // inside a surrogate pair.
    await sendMessageMeshtastic("channel:3", "😀😀😀", {
      cfg: {
        channels: {
          meshtastic: {
            host: "192.168.1.10",
            textChunkLimit: 8,
            groupTransmit: true,
          },
        },
      } as CoreConfig,
      ackWaitMs: 50,
    });

    expect(sendText).toHaveBeenNthCalledWith(1, "😀😀", "broadcast", true, 3, undefined);
    expect(sendText).toHaveBeenNthCalledWith(2, "😀", "broadcast", true, 3, undefined);
  });

  it("marks outbound text before sendText can emit a local echo", async () => {
    const sendText = vi.fn(async (text: string) => {
      expect(isOutboundEcho(text)).toBe(true);
      return 101;
    });
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: {
        sendText,
        sendRaw: rawSendVia(sendText),
        queue: {
          getState: () => [{ id: 101, added: new Date() }],
        },
      },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    await sendMessageMeshtastic("channel:3", "echo me", {
      cfg: createConfig({ groupTransmit: true }),
      ackWaitMs: 50,
    });

    expect(sendText).toHaveBeenCalledWith("echo me", "broadcast", true, 3, undefined);
  });

  it("uses a timestamp fallback message id when ACK and queue id are unavailable", async () => {
    // Group path only: a DM knows its own packet id since #91, so it never
    // needs the fallback.
    const sendText = vi.fn(() => new Promise<number>(() => undefined));
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: {
        sendText,
        sendRaw: rawSendVia(sendText),
      },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);

    const result = await sendMessageMeshtastic("channel:0", "no ack", {
      cfg: createConfig({ groupTransmit: true }),
      ackWaitMs: 1,
    });

    expect(result.messageId).toMatch(/^fallback:\d+$/);
  });
});

describe("reserved broadcast refusal", () => {
  afterEach(() => {
    clearOutboundEchoCache();
    vi.clearAllMocks();
    clearSendRateLimitState();
  });

  const BROADCAST_FORMS = [
    "4294967295",
    "node:4294967295",
    "!ffffffff",
    "!FFFFFFFF",
    "meshtastic:!ffffffff",
    "!0ffffffff",
    "^all",
    "^ALL",
    "meshtastic:^all",
  ];

  it.each(BROADCAST_FORMS)("refuses %s by default", async (form) => {
    const sendText = vi.fn(async () => 42);
    getMeshtasticDeviceMock.mockReturnValue({
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    });

    await expect(
      sendMessageMeshtastic(form, "no broadcast", { cfg: createConfig() }),
    ).rejects.toThrow(/reserved broadcast/i);
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each(BROADCAST_FORMS)("refuses %s even with groupTransmit opted in", async (form) => {
    const sendText = vi.fn(async () => 42);
    getMeshtasticDeviceMock.mockReturnValue({
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    });

    await expect(
      sendMessageMeshtastic(form, "no broadcast", {
        cfg: createConfig({ groupTransmit: true }),
      }),
    ).rejects.toThrow(/reserved broadcast/i);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("still allows a direct node DM with groupTransmit opted in", async () => {
    const sendText = vi.fn(async () => 42);
    getMeshtasticDeviceMock.mockReturnValue({
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: { sendText, sendRaw: rawSendVia(sendText) },
    });

    const result = await sendMessageMeshtastic("!00000002", "dm ok", {
      cfg: createConfig({ groupTransmit: true }),
      ackWaitMs: 50,
    });

    expect(sendText).toHaveBeenCalledWith("dm ok", 2, true, undefined, undefined);
    expect(result.target).toBe("!00000002");
  });
});

describe("out-of-range node number refusal", () => {
  afterEach(() => {
    clearOutboundEchoCache();
    vi.clearAllMocks();
    clearSendRateLimitState();
  });

  it.each(["!1ffffffff", "node:4294967296", "!00000000", "node:0"])(
    "refuses %s as out of range",
    async (form) => {
      const sendText = vi.fn(async () => 42);
      getMeshtasticDeviceMock.mockReturnValue({
        accountId: "default",
        myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
        device: { sendText, sendRaw: rawSendVia(sendText) },
      });

      await expect(
        sendMessageMeshtastic(form, "no wrap", {
          cfg: createConfig({ groupTransmit: true }),
        }),
      ).rejects.toThrow(/valid node numbers are 1-4294967294/);
      expect(sendText).not.toHaveBeenCalled();
    },
  );

  it("refuses at the device exit even when called directly", async () => {
    const sendText = vi.fn(async () => 42);
    const handle = { accountId: "default", myNodeNum: 123, firmwareVersion: "2.7.15.567b8ea", device: { sendText, sendRaw: rawSendVia(sendText) } };

    await expect(
      sendTextWithoutBlockingForAck({ handle, text: "wrap", destination: 8589934591 }),
    ).rejects.toThrow(/not a valid node number/);
    expect(sendText).not.toHaveBeenCalled();

    const ok = await sendTextWithoutBlockingForAck({
      handle,
      text: "ok",
      destination: 2,
      ackWaitMs: 5,
    });
    expect(sendText).toHaveBeenCalledWith("ok", 2, true, undefined, undefined);
    expect(ok).toBe(42);
  });
});

describe("unicode sends (issue #17)", () => {
  afterEach(() => {
    vi.clearAllMocks();
    clearOutboundEchoCache();
    clearSendRateLimitState();
  });

  function createFakeDevice(sendTextImpl: (text: string) => Promise<number>) {
    const sendText = vi.fn(sendTextImpl);
    const handle = {
      accountId: "default",
      myNodeNum: 123,
      firmwareVersion: "2.7.15.567b8ea",
      device: {
        sendText,
        sendRaw: rawSendVia(sendText),
        queue: { getState: () => [] as Array<{ id: number; added?: Date }> },
      },
    };
    getMeshtasticDeviceMock.mockReturnValue(handle);
    return { sendText, handle };
  }

  const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

  it("fails visibly when the radio answers TOO_LARGE for a sent part", async () => {
    // @meshtastic/core rejects the queued packet with a plain {id, error}
    // object (Routing_Error.TOO_LARGE = 7); the plugin must convert that into
    // a named error instead of letting an opaque object escape.
    const { sendText } = createFakeDevice(() => Promise.reject({ id: 7, error: 7 }));

    await expect(
      sendMessageMeshtastic("!00000002", "hello mesh", { cfg: createConfig(), ackWaitMs: 50 }),
    ).rejects.toThrow(/TOO_LARGE/);
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  it("re-splits a 200-character host pre-chunked piece into byte-limited packets", async () => {
    // The host pre-chunker (outbound-base.ts, textChunkLimit 200, character-
    // based) hands over 200-code-point pieces; Russian at ~2 bytes/char makes
    // that ~370 bytes — over the radio cap before this fix.
    const piece = "Привет! Это тестовое сообщение для проверки разбиения длинных ответов. ";
    const twoHundred = Array.from(piece.repeat(3)).slice(0, 200).join("");
    const sent: string[] = [];
    const { sendText } = createFakeDevice((text: string) => {
      sent.push(text);
      return new Promise<number>(() => undefined);
    });

    await sendMessageMeshtastic("!00000002", twoHundred, { cfg: createConfig(), ackWaitMs: 1 });

    expect(sent.length).toBeGreaterThan(1);
    for (const part of sent) {
      expect(utf8Bytes(part)).toBeLessThanOrEqual(200); // default chunk limit, bytes
    }
  });

  it("counts the byte-chunked packets, not the 200-character pieces (whole-message refusal)", async () => {
    // ~860 bytes of Chinese → 5 packets at the 200-byte default; a budget of
    // 2 must refuse the whole message before anything goes on air.
    const text = UNICODE_CORPUS.chineseSimplified.text.repeat(8);
    const { sendText } = createFakeDevice(() => new Promise<number>(() => undefined));
    const cfg = createConfig({ sendRateLimit: { maxSends: 2, windowMs: 60_000 } });

    await expect(sendMessageMeshtastic("!00000002", text, { cfg, ackWaitMs: 1 })).rejects.toThrow(
      /rate limit/,
    );
    expect(sendText).not.toHaveBeenCalled();
  });

  it("clamps a configured textChunkLimit above 221 for the wire", async () => {
    const text = "абвгд".repeat(50); // 250 Cyrillic chars = 500 bytes
    const sent: string[] = [];
    const { sendText } = createFakeDevice((part: string) => {
      sent.push(part);
      return new Promise<number>(() => undefined);
    });
    const cfg = createConfig({ textChunkLimit: 500 });

    await sendMessageMeshtastic("!00000002", text, { cfg, ackWaitMs: 1 });

    expect(sent.length).toBeGreaterThan(2); // 500 bytes at 221 → 3 packets
    for (const part of sent) {
      expect(utf8Bytes(part)).toBeLessThanOrEqual(221);
    }
  });
});
