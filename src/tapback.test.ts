import { describe, expect, it } from "vitest";
import { TapbackMarks, tapbackFromDecoded } from "./tapback.js";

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
