import { describe, expect, it } from "vitest";
import { MeshtasticConfigSchema } from "./config-schema.js";

describe("airtimeBudget schema", () => {
  it("accepts loosened limits up to 100 and rejects values above", () => {
    const ok = MeshtasticConfigSchema.safeParse({
      airtimeBudget: { dutyCyclePercent: 100, nodeCeilingPercent: 100, busyChannelPercent: 100 },
    });
    expect(ok.success).toBe(true);
    expect(MeshtasticConfigSchema.safeParse({ airtimeBudget: { dutyCyclePercent: 101 } }).success).toBe(false);
  });
});
