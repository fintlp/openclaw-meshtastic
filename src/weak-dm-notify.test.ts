import { beforeEach, describe, expect, it, vi } from "vitest";
import { notifyOwnerInMainSession } from "./weak-dm-notify.js";

const { enqueueSystemEventMock, mainKeyMock } = vi.hoisted(() => ({
  enqueueSystemEventMock: vi.fn(() => true),
  mainKeyMock: vi.fn(() => "agent:main:main"),
}));
vi.mock("openclaw/plugin-sdk/system-event-runtime", () => ({
  enqueueSystemEvent: enqueueSystemEventMock,
  resolveMainSessionKeyFromConfig: mainKeyMock,
}));

beforeEach(() => {
  enqueueSystemEventMock.mockClear();
  enqueueSystemEventMock.mockReturnValue(true);
  mainKeyMock.mockReturnValue("agent:main:main");
});

describe("notifyOwnerInMainSession", () => {
  it("starts a main-session turn when the host has session events", async () => {
    const target = { opaque: true };
    const system = {
      captureSessionEventTarget: vi.fn(async () => target),
      enqueueSessionEvent: vi.fn(() => ({ accepted: Promise.resolve({ ok: true }) })),
    };
    const result = await notifyOwnerInMainSession({ system, text: "note", contextKey: "k" });
    expect(result).toBe("turn");
    expect(system.captureSessionEventTarget).toHaveBeenCalledWith("main", "agent:main:main");
    expect(system.enqueueSessionEvent).toHaveBeenCalledWith("note", {
      agentId: "main",
      sessionKey: "agent:main:main",
      expectedTarget: target,
      contextKey: "k",
    });
    expect(enqueueSystemEventMock).not.toHaveBeenCalled();
  });

  it("queues a passive note on hosts without session events (OpenClaw 2026.10.5)", async () => {
    const result = await notifyOwnerInMainSession({ system: {}, text: "note", contextKey: "k" });
    expect(result).toBe("queued");
    expect(enqueueSystemEventMock).toHaveBeenCalledWith("note", {
      sessionKey: "agent:main:main",
      contextKey: "k",
    });
  });

  it("falls back to a note when the turn is refused or throws", async () => {
    const log = vi.fn();
    const refused = {
      captureSessionEventTarget: vi.fn(async () => ({})),
      enqueueSessionEvent: vi.fn(() => ({ accepted: Promise.resolve({ ok: false, error: "busy" }) })),
    };
    expect(await notifyOwnerInMainSession({ system: refused, text: "n", contextKey: "k", log })).toBe("queued");
    const throwing = {
      captureSessionEventTarget: vi.fn(async () => {
        throw new Error("no target");
      }),
      enqueueSessionEvent: vi.fn(),
    };
    expect(await notifyOwnerInMainSession({ system: throwing, text: "n", contextKey: "k", log })).toBe("queued");
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("never throws", async () => {
    mainKeyMock.mockImplementation(() => {
      throw new Error("no config");
    });
    expect(await notifyOwnerInMainSession({ system: undefined, text: "n", contextKey: "k" })).toBe("failed");
    mainKeyMock.mockReturnValue("agent:main:main");
    enqueueSystemEventMock.mockImplementation(() => {
      throw new Error("queue full");
    });
    expect(await notifyOwnerInMainSession({ system: undefined, text: "n", contextKey: "k" })).toBe("failed");
  });
});
