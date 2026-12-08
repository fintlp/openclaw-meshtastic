import { describe, expect, it } from "vitest";
import { meshtasticPlugin } from "./channel.js";
import {
  chunkMeshtasticOutboundText,
  chunkUtf8,
  chunkUtf8WithNumbering,
  MESHTASTIC_TEXT_PAYLOAD_LIMIT,
} from "./send.js";

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;
import { UNICODE_CORPUS } from "./test-fixtures/unicode-corpus.js";

describe("chunk numbering (port of openclaw-meshcore)", () => {
  it("is off by default: no prefix, same chunks as before", () => {
    const text = "word ".repeat(120);
    expect(chunkMeshtasticOutboundText(text, {})).toEqual(chunkUtf8(text, 200));
    expect(chunkMeshtasticOutboundText(text, { chunkNumbering: false })).toEqual(chunkUtf8(text, 200));
  });

  it("never prefixes a single-part reply", () => {
    expect(chunkMeshtasticOutboundText("hello mesh", { chunkNumbering: true })).toEqual(["hello mesh"]);
  });

  it("numbers every part [n/N] and keeps each packet within the byte limit", () => {
    const text = "word ".repeat(120); // ~600 bytes
    const chunks = chunkMeshtasticOutboundText(text, { chunkNumbering: true });
    expect(chunks.length).toBeGreaterThan(1);
    chunks.forEach((chunk, index) => {
      expect(chunk.startsWith(`[${index + 1}/${chunks.length}] `)).toBe(true);
      expect(utf8Bytes(chunk)).toBeLessThanOrEqual(200);
    });
    const body = chunks.map((chunk) => chunk.replace(/^\[\d+\/\d+\] /, "")).join(" ");
    expect(body.split(/\s+/).filter(Boolean)).toHaveLength(120);
  });

  it("budgets a two-digit prefix when the count reaches 10", () => {
    const text = "x".repeat(39) + " ";
    const long = text.repeat(40); // ~1600 bytes at limit 40 -> well over 10 parts
    const chunks = chunkUtf8WithNumbering(long, 60, true);
    expect(chunks.length).toBeGreaterThanOrEqual(10);
    for (const chunk of chunks) {
      expect(utf8Bytes(chunk)).toBeLessThanOrEqual(60);
    }
    expect(chunks[0]!.startsWith(`[1/${chunks.length}] `)).toBe(true);
  });

  it("keeps multibyte text within the payload cap with numbering on", () => {
    for (const entry of Object.values(UNICODE_CORPUS)) {
      const long = entry.text.repeat(12);
      const chunks = chunkMeshtasticOutboundText(long, {
        chunkNumbering: true,
        textChunkLimit: MESHTASTIC_TEXT_PAYLOAD_LIMIT,
      });
      for (const chunk of chunks) {
        expect(utf8Bytes(chunk)).toBeLessThanOrEqual(MESHTASTIC_TEXT_PAYLOAD_LIMIT);
      }
    }
  });

  it("regression: the host does not pre-chunk, but still sees textChunkLimit (issue #2)", () => {
    const outbound = meshtasticPlugin.outbound as Record<string, unknown>;
    expect(outbound.chunker).toBeNull();
    expect(outbound.textChunkLimit).toBe(200);
  });
});
