import { describe, expect, it } from "vitest";
import { resolveMeshtasticDisableBlockStreaming } from "./block-streaming.js";
import { MeshtasticConfigSchema } from "./config-schema.js";

describe("resolveMeshtasticDisableBlockStreaming", () => {
  it("leaves the host default when nothing is set", () => {
    expect(resolveMeshtasticDisableBlockStreaming({})).toBeUndefined();
    expect(resolveMeshtasticDisableBlockStreaming(undefined)).toBeUndefined();
    expect(resolveMeshtasticDisableBlockStreaming({ streaming: { chunkMode: "newline" } })).toBeUndefined();
  });

  it("maps streaming.block.enabled to disableBlockStreaming", () => {
    expect(resolveMeshtasticDisableBlockStreaming({ streaming: { block: { enabled: false } } })).toBe(true);
    expect(resolveMeshtasticDisableBlockStreaming({ streaming: { block: { enabled: true } } })).toBe(false);
  });

  it("reads the key the schema accepts, and the schema refuses the old one", () => {
    const parsed = MeshtasticConfigSchema.parse({ host: "node.local", streaming: { block: { enabled: false } } });
    expect(resolveMeshtasticDisableBlockStreaming(parsed)).toBe(true);
    expect(MeshtasticConfigSchema.safeParse({ host: "node.local", blockStreaming: false }).success).toBe(false);
  });
});
