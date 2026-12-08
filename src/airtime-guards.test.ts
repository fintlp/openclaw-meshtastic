import { afterEach, describe, expect, it } from "vitest";
import {
  AIRTIME_BUDGET_DEFAULTS,
  airtimeUsedMs,
  assertAirtimeBudget,
  clearAirtimeState,
  getNodeAirtime,
  NODE_AIRTIME_MAX_AGE_MS,
  recordNodeTxCounter,
  resolveAirtimeBudget,
  setNodeAirtime,
} from "./airtime.js";
import { SendRateLimitExceededError } from "./rate-limit.js";

const budget = resolveAirtimeBudget(undefined);
const base = { accountId: "default", budget, channelLabel: "Mesh", configPath: "channels.x.airtimeBudget" };
const NOW = 1_800_000_000_000;

function refusal(fn: () => void): SendRateLimitExceededError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SendRateLimitExceededError);
    return err as SendRateLimitExceededError;
  }
  throw new Error("expected a refusal");
}

describe("measured guard defaults", () => {
  it("ceiling 10% of the node's hour, brake at 25% channel utilization", () => {
    expect(AIRTIME_BUDGET_DEFAULTS.nodeCeilingPercent).toBe(10);
    expect(AIRTIME_BUDGET_DEFAULTS.busyChannelPercent).toBe(25);
    expect(resolveAirtimeBudget({ busyChannelPercent: 0, nodeCeilingPercent: 0 })).toMatchObject({
      busyChannelPercent: 0,
      nodeCeilingPercent: 10,
    });
  });
});

describe("busy-channel brake", () => {
  afterEach(() => clearAirtimeState());

  it("refuses while the node measures the channel at or above the brake, and charges nothing", () => {
    setNodeAirtime("default", { at: NOW, channelPercent: 31.5 });
    const err = refusal(() => assertAirtimeBudget({ ...base, packetMs: [1_000], now: NOW + 1_000 }));
    expect(err.message).toMatch(/channel busy: the node measures 31\.5% channel utilization \(brake at 25%/);
    expect(err.retryAfterMs).toBe(60_000);
    expect(airtimeUsedMs("default", budget, NOW + 1_000)).toBe(0);
  });

  it("lets sends through below the brake, when off, and when the measurement is stale", () => {
    setNodeAirtime("default", { at: NOW, channelPercent: 24.9 });
    expect(() => assertAirtimeBudget({ ...base, packetMs: [1_000], now: NOW })).not.toThrow();
    setNodeAirtime("default", { at: NOW, channelPercent: 80 });
    const off = resolveAirtimeBudget({ busyChannelPercent: 0 });
    expect(() => assertAirtimeBudget({ ...base, budget: off, packetMs: [1_000], now: NOW })).not.toThrow();
    expect(() =>
      assertAirtimeBudget({ ...base, packetMs: [1_000], now: NOW + NODE_AIRTIME_MAX_AGE_MS + 1 }),
    ).not.toThrow();
  });
});

describe("measured node ceiling", () => {
  afterEach(() => clearAirtimeState());

  it("refuses when the node's own hour plus this message would pass 10%", () => {
    // 9.5% measured; 20 s more is 0.56% of an hour -> 10.06%.
    setNodeAirtime("default", { at: NOW, txPercent: 9.5 });
    const err = refusal(() => assertAirtimeBudget({ ...base, packetMs: [10_000, 10_000], now: NOW }));
    expect(err.message).toMatch(/node airtime ceiling reached: the node measures 9\.50%.*10\.06%.*ceiling 10%/);
    expect(err.retryAfterMs).toBe(300_000);
    // A message that still fits under the ceiling goes through.
    expect(() => assertAirtimeBudget({ ...base, packetMs: [10_000], now: NOW })).not.toThrow();
  });

  it("keeps the last value of a field a newer sample does not carry, and ignores junk", () => {
    setNodeAirtime("default", { at: NOW, txPercent: 4, channelPercent: 12 });
    setNodeAirtime("default", { at: NOW + 10, channelPercent: 13 });
    expect(getNodeAirtime("default")).toEqual({ at: NOW + 10, txPercent: 4, channelPercent: 13 });
    setNodeAirtime("default", { at: NOW + 20, txPercent: Number.NaN, channelPercent: 400 });
    expect(getNodeAirtime("default")?.at).toBe(NOW + 10);
  });
});

describe("recordNodeTxCounter (cumulative txAirSecs)", () => {
  afterEach(() => clearAirtimeState());

  it("turns the counter into the TX share of the last hour", () => {
    recordNodeTxCounter("default", 1_000, NOW);
    recordNodeTxCounter("default", 1_180, NOW + 30 * 60_000);
    expect(getNodeAirtime("default")?.txPercent).toBeCloseTo(5, 5);
    // 70 minutes in: the baseline moves to the sample at or before the hour mark.
    recordNodeTxCounter("default", 1_360, NOW + 70 * 60_000);
    expect(getNodeAirtime("default")?.txPercent).toBeCloseTo(10, 5);
  });

  it("starts a new series when the counter goes backwards (node reboot)", () => {
    recordNodeTxCounter("default", 5_000, NOW);
    recordNodeTxCounter("default", 12, NOW + 60_000);
    expect(getNodeAirtime("default")?.txPercent).toBe(0);
    recordNodeTxCounter("default", 48, NOW + 120_000);
    expect(getNodeAirtime("default")?.txPercent).toBeCloseTo(1, 5);
  });
});

describe("loosening the limits", () => {
  afterEach(() => clearAirtimeState());

  it("accepts values above the EU868 defaults, up to 100", () => {
    const loose = resolveAirtimeBudget({ dutyCyclePercent: 50, nodeCeilingPercent: 60, busyChannelPercent: 80 });
    expect(loose).toMatchObject({ dutyCyclePercent: 50, nodeCeilingPercent: 60, busyChannelPercent: 80 });
    setNodeAirtime("default", { at: NOW, txPercent: 40, channelPercent: 70 });
    expect(() => assertAirtimeBudget({ ...base, budget: loose, packetMs: [600_000], now: NOW })).not.toThrow();
    expect(resolveAirtimeBudget({ dutyCyclePercent: 101 }).dutyCyclePercent).toBe(9);
  });
});

