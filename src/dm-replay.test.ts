import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DM_REPLAY_RETENTION_MS,
  checkDmReplay,
  dmReplayHistoryPath,
  dmReplayHistorySize,
  logDmReplayDrop,
  parseDmPacketId,
  recordDmAdmitted,
  resetDmReplayHistoryForTests,
  setDmReplayLimitsForTests,
  setDmReplayPathForTests,
} from "./dm-replay.js";

const T0 = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;

function freshPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "meshtastic-dm-replay-"));
  return join(dir, "meshtastic-dm-replay.json");
}

/** Simulates a gateway restart: memory is cleared, the file is reread. */
function restart(path: string): void {
  setDmReplayPathForTests(path);
}

describe("DM replay history (#93)", () => {
  let path: string;

  beforeEach(() => {
    // Loading prunes by the real clock, so the clock must stay near T0.
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    resetDmReplayHistoryForTests();
    path = freshPath();
    setDmReplayPathForTests(path);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("parses decimal u32 packet ids only", () => {
    expect(parseDmPacketId("0")).toBe(0);
    expect(parseDmPacketId("4294967295")).toBe(4294967295);
    expect(parseDmPacketId("4294967296")).toBeUndefined();
    expect(parseDmPacketId("-1")).toBeUndefined();
    expect(parseDmPacketId("12a")).toBeUndefined();
    expect(parseDmPacketId("")).toBeUndefined();
  });

  it("names the file per account like the other state files", () => {
    resetDmReplayHistoryForTests();
    expect(dmReplayHistoryPath("default").endsWith("/meshtastic-dm-replay.json")).toBe(true);
    expect(dmReplayHistoryPath("work").endsWith("/meshtastic-dm-replay.work.json")).toBe(true);
  });

  it("records, detects and survives a restart; file mode 0600, no temp file left", () => {
    recordDmAdmitted({ accountId: "a", from: 2, packetId: 77, verified: true, now: T0 });
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 77, now: T0 + DAY })).toEqual({
      replay: true,
      firstAdmittedAt: T0,
    });
    expect(checkDmReplay({ accountId: "a", from: 3, packetId: 77, now: T0 })).toEqual({ replay: false });
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 78, now: T0 })).toEqual({ replay: false });

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(`${path}.tmp`)).toBe(false);

    restart(path);
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 77, now: T0 + 2 * DAY }).replay).toBe(true);
  });

  it("keeps the first admission time when the same DM is recorded again", () => {
    recordDmAdmitted({ accountId: "a", from: 2, packetId: 1, verified: false, now: T0 });
    recordDmAdmitted({ accountId: "a", from: 2, packetId: 1, verified: false, now: T0 + DAY });
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 1, now: T0 + DAY })).toEqual({
      replay: true,
      firstAdmittedAt: T0,
    });
    expect(dmReplayHistorySize("a")).toBe(1);
  });

  it("expires entries after 30 days, in memory and on load", () => {
    recordDmAdmitted({ accountId: "a", from: 2, packetId: 1, verified: true, now: T0 });
    const later = T0 + DM_REPLAY_RETENTION_MS + 1;
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 1, now: later }).replay).toBe(false);
    // A new record after expiry prunes the old entry and starts a new one.
    recordDmAdmitted({ accountId: "a", from: 2, packetId: 1, verified: true, now: later });
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 1, now: later })).toEqual({
      replay: true,
      firstAdmittedAt: later,
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(later + DM_REPLAY_RETENTION_MS + 1);
      restart(path);
      expect(checkDmReplay({ accountId: "a", from: 2, packetId: 1 }).replay).toBe(false);
      expect(dmReplayHistorySize("a")).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts empty with one log line on a corrupt file, and never throws", () => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{ not json", { mode: 0o600 });
    restart(path);
    const log = vi.fn();
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 1, now: T0, log })).toEqual({
      replay: false,
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0][0])).toContain("starting empty");
    // The next record rewrites a valid file.
    recordDmAdmitted({ accountId: "a", from: 2, packetId: 1, verified: false, now: T0, log });
    const doc = JSON.parse(readFileSync(path, "utf8")) as { version: number; entries: unknown[] };
    expect(doc.version).toBe(1);
    expect(doc.entries).toEqual([[2, 1, T0, 0]]);
  });

  it("skips malformed rows and keeps the valid ones", () => {
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        entries: [
          [2, 5, T0, 1],
          ["x", 5, T0, 1],
          [0, 5, T0, 1],
          [2, -1, T0, 1],
          [2, 6, "soon", 1],
          null,
          [3, 7, T0, 0],
        ],
      }),
    );
    restart(path);
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 5, now: T0 }).replay).toBe(true);
    expect(checkDmReplay({ accountId: "a", from: 3, packetId: 7, now: T0 }).replay).toBe(true);
    expect(dmReplayHistorySize("a")).toBe(2);
  });

  it("a write failure keeps the in-memory history and logs, without throwing", () => {
    // The target path is a directory, so the rename fails.
    mkdirSync(path, { recursive: true });
    restart(path);
    const log = vi.fn();
    expect(() =>
      recordDmAdmitted({ accountId: "a", from: 2, packetId: 9, verified: true, now: T0, log }),
    ).not.toThrow();
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 9, now: T0 }).replay).toBe(true);
    expect(log.mock.calls.some((c) => String(c[0]).includes("write to"))).toBe(true);
    expect(existsSync(`${path}.tmp`)).toBe(false);
  });

  it("a forged flood cannot evict verified entries (account cap)", () => {
    setDmReplayLimitsForTests({ maxEntries: 5, maxPerSender: 100 });
    // Two real, verified DMs first (oldest).
    recordDmAdmitted({ accountId: "a", from: 10, packetId: 1, verified: true, now: T0 });
    recordDmAdmitted({ accountId: "a", from: 11, packetId: 1, verified: true, now: T0 + 1 });
    // Then a flood of unverified DMs from many forged senders.
    for (let i = 0; i < 50; i++) {
      recordDmAdmitted({ accountId: "a", from: 1000 + i, packetId: i, verified: false, now: T0 + 10 + i });
    }
    expect(dmReplayHistorySize("a")).toBe(5);
    expect(checkDmReplay({ accountId: "a", from: 10, packetId: 1, now: T0 + 100 }).replay).toBe(true);
    expect(checkDmReplay({ accountId: "a", from: 11, packetId: 1, now: T0 + 100 }).replay).toBe(true);
    // The newest unverified entries survive, the oldest went first.
    expect(checkDmReplay({ accountId: "a", from: 1049, packetId: 49, now: T0 + 100 }).replay).toBe(true);
    expect(checkDmReplay({ accountId: "a", from: 1000, packetId: 0, now: T0 + 100 }).replay).toBe(false);
  });

  it("when every entry is verified the oldest verified one goes", () => {
    setDmReplayLimitsForTests({ maxEntries: 3, maxPerSender: 100 });
    for (let i = 0; i < 4; i++) {
      recordDmAdmitted({ accountId: "a", from: 10 + i, packetId: 1, verified: true, now: T0 + i });
    }
    expect(dmReplayHistorySize("a")).toBe(3);
    expect(checkDmReplay({ accountId: "a", from: 10, packetId: 1, now: T0 + 9 }).replay).toBe(false);
    expect(checkDmReplay({ accountId: "a", from: 13, packetId: 1, now: T0 + 9 }).replay).toBe(true);
  });

  it("the per-sender cap evicts that sender's unverified entries first", () => {
    setDmReplayLimitsForTests({ maxEntries: 100, maxPerSender: 3 });
    recordDmAdmitted({ accountId: "a", from: 2, packetId: 1, verified: true, now: T0 });
    for (let i = 0; i < 10; i++) {
      recordDmAdmitted({ accountId: "a", from: 2, packetId: 100 + i, verified: false, now: T0 + 1 + i });
    }
    recordDmAdmitted({ accountId: "a", from: 9, packetId: 1, verified: false, now: T0 + 50 });
    expect(checkDmReplay({ accountId: "a", from: 2, packetId: 1, now: T0 + 60 }).replay).toBe(true);
    expect(checkDmReplay({ accountId: "a", from: 9, packetId: 1, now: T0 + 60 }).replay).toBe(true);
    expect(dmReplayHistorySize("a")).toBe(4);
  });

  it("keeps accounts apart", () => {
    resetDmReplayHistoryForTests({ memoryOnly: true });
    recordDmAdmitted({ accountId: "a", from: 2, packetId: 1, verified: true, now: T0 });
    expect(checkDmReplay({ accountId: "b", from: 2, packetId: 1, now: T0 }).replay).toBe(false);
  });

  it("throttles the drop line to one per minute per account and reports the suppressed count", () => {
    const log = vi.fn();
    const base = { accountId: "a", senderId: "!00000002", firstAdmittedAt: T0 - 2 * DAY, log };
    logDmReplayDrop({ ...base, packetId: 1, now: T0 });
    logDmReplayDrop({ ...base, packetId: 2, now: T0 + 1_000 });
    logDmReplayDrop({ ...base, packetId: 3, now: T0 + 2_000 });
    logDmReplayDrop({ ...base, packetId: 4, now: T0 + 61_000 });
    expect(log).toHaveBeenCalledTimes(2);
    expect(String(log.mock.calls[0][0])).toBe(
      "meshtastic: drop DM replay (sender !00000002 packet 1 was first admitted 2.0 d ago; the DM replay history keeps 30 days)",
    );
    expect(String(log.mock.calls[1][0])).toContain("(2 more DM replay drop(s) since the last line)");
  });
});
