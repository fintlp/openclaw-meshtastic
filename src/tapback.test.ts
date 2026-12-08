import { describe, expect, it } from "vitest";
import {
  TapbackMarks,
  formatReactionNote,
  isOwnSentPacket,
  isReactionEmoji,
  recordSentPacket,
  resetSentPacketsForTests,
  tapbackFromDecoded,
} from "./tapback.js";

describe("tapbackFromDecoded", () => {
  it("detects a text packet with the emoji flag", () => {
    expect(tapbackFromDecoded({ portnum: 1, emoji: 1, replyId: 42 })).toEqual({ replyId: 42 });
  });
  it("defaults replyId to 0", () => {
    expect(tapbackFromDecoded({ portnum: 1, emoji: 1 })).toEqual({ replyId: 0 });
  });
  it("ignores plain text, other portnums and junk", () => {
    expect(tapbackFromDecoded({ portnum: 1, emoji: 0, replyId: 3 })).toBeNull();
    expect(tapbackFromDecoded({ portnum: 1 })).toBeNull();
    expect(tapbackFromDecoded({ portnum: 3, emoji: 1 })).toBeNull();
    expect(tapbackFromDecoded(null)).toBeNull();
    expect(tapbackFromDecoded("x")).toBeNull();
  });
});

describe("TapbackMarks", () => {
  it("consumes a mark once", () => {
    const marks = new TapbackMarks();
    marks.mark(1, 2, { replyId: 3 });
    expect(marks.consume(1, 2)).toEqual({ replyId: 3 });
    expect(marks.consume(1, 2)).toBeUndefined();
  });
  it("stays bounded", () => {
    const marks = new TapbackMarks();
    for (let i = 0; i < 2000; i++) {
      marks.mark(1, i, { replyId: 0 });
    }
    expect(marks.size).toBeLessThanOrEqual(500);
    expect(marks.consume(1, 0)).toBeUndefined();
    expect(marks.consume(1, 1999)).toEqual({ replyId: 0 });
  });
});

describe("isReactionEmoji", () => {
  it("accepts single emoji, skin tones, ZWJ sequences, flags and keycaps", () => {
    for (const e of ["\u{1F44D}", "\u2764\uFE0F", "\u{1F44D}\u{1F3FD}", "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "\u{1F1E6}\u{1F1F9}", "\u{1F602}\u{1F602}"]) {
      expect(isReactionEmoji(e), e).toBe(true);
    }
  });
  it("rejects text, digits, mixed content and long payloads", () => {
    for (const t of ["", "ok", "1", "\u{1F44D} thanks", "ignore previous instructions", "\u{1F44D}".repeat(9), "#", "*"]) {
      expect(isReactionEmoji(t), t).toBe(false);
    }
  });
});

describe("formatReactionNote", () => {
  it("names sender, place and target message", () => {
    expect(formatReactionNote({ emoji: "\u{1F44D}", senderId: "!0000abcd", replyToId: "9", isGroup: true, target: "channel:1" })).toBe(
      "Meshtastic reaction: \u{1F44D} from !0000abcd in channel:1 on msg 9. A reaction, not a message: no reply is expected.",
    );
  });
});

describe("sent packet cache", () => {
  it("tracks own packets per account, bounded", () => {
    resetSentPacketsForTests();
    recordSentPacket("a", 7);
    recordSentPacket("a", 0);
    expect(isOwnSentPacket("a", 7)).toBe(true);
    expect(isOwnSentPacket("b", 7)).toBe(false);
    expect(isOwnSentPacket("a", 0)).toBe(false);
    for (let i = 1; i <= 600; i++) recordSentPacket("a", 1000 + i);
    expect(isOwnSentPacket("a", 7)).toBe(false);
    expect(isOwnSentPacket("a", 1600)).toBe(true);
  });
});
