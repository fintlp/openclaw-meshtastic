import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AIRTIME_BUDGET_DEFAULTS,
  airtimeBudgetMs,
  airtimeUsedMs,
  assertAirtimeBudget,
  clearAirtimeState,
  getAccountRadio,
  loraTimeOnAirMs,
  packetsThatFit,
  resolveAirtimeBudget,
  setAccountRadio,
  setAirtimePersistDirForTests,
} from "./airtime.js";
import { effectiveSendRateLimitConfig, resolveAccountAirtime } from "./airtime-limits.js";
import {
  MESHTASTIC_FALLBACK_RADIO,
  meshtasticPacketMs,
  meshtasticRadioFromLoraConfig,
} from "./lora-radio.js";
import { SendRateLimitExceededError } from "./rate-limit.js";

const budget = resolveAirtimeBudget(undefined);
const base = { accountId: "default", budget, channelLabel: "Meshtastic", configPath: "channels.meshtastic.airtimeBudget" };

describe("loraTimeOnAirMs (Semtech formula)", () => {
  it("matches the Semtech calculator for SF7/125 kHz/CR4/5, 8-symbol preamble, 10 bytes", () => {
    const ms = loraTimeOnAirMs(10, { bandwidthHz: 125_000, spreadingFactor: 7, codingRate: 5, preambleSymbols: 8 });
    expect(ms).toBeCloseTo(41.216, 2);
  });

  it("puts a full 233-byte LongFast packet at about 2.0 s", () => {
    expect(loraTimeOnAirMs(233, MESHTASTIC_FALLBACK_RADIO)).toBeCloseTo(1992.7, 0);
  });

  it("applies low data rate optimisation when a symbol exceeds 16 ms (LongSlow)", () => {
    const longSlow = meshtasticRadioFromLoraConfig({ modemPreset: 1 })!;
    expect(loraTimeOnAirMs(50, longSlow)).toBeCloseTo(3547.1, 0);
  });
});

describe("meshtasticRadioFromLoraConfig", () => {
  it("maps presets, LongFast by default", () => {
    expect(meshtasticRadioFromLoraConfig({ usePreset: true })).toEqual(MESHTASTIC_FALLBACK_RADIO);
    expect(meshtasticRadioFromLoraConfig({ usePreset: true, modemPreset: 8 })).toMatchObject({
      bandwidthHz: 500_000,
      spreadingFactor: 7,
      codingRate: 5,
    });
  });

  it("maps custom settings, including the firmware's fractional bandwidth shorthand", () => {
    expect(
      meshtasticRadioFromLoraConfig({ usePreset: false, bandwidth: 62, spreadFactor: 8, codingRate: 8 }),
    ).toMatchObject({ bandwidthHz: 62_500, spreadingFactor: 8, codingRate: 8 });
  });

  it("returns undefined for unknown presets or incomplete custom settings", () => {
    expect(meshtasticRadioFromLoraConfig({ modemPreset: 99 })).toBeUndefined();
    expect(meshtasticRadioFromLoraConfig({ usePreset: false, bandwidth: 125 })).toBeUndefined();
    expect(meshtasticRadioFromLoraConfig(undefined)).toBeUndefined();
  });
});

describe("account radio settings", () => {
  afterEach(() => clearAirtimeState());

  it("falls back until the node reports, and ignores implausible values", () => {
    expect(getAccountRadio("a", MESHTASTIC_FALLBACK_RADIO)).toEqual({ radio: MESHTASTIC_FALLBACK_RADIO, reported: false });
    setAccountRadio("a", { bandwidthHz: 125_000, spreadingFactor: 12, codingRate: 8, preambleSymbols: 16 });
    expect(getAccountRadio("a", MESHTASTIC_FALLBACK_RADIO).reported).toBe(true);
    setAccountRadio("a", { bandwidthHz: 0, spreadingFactor: 40, codingRate: 2, preambleSymbols: 16 });
    expect(getAccountRadio("a", MESHTASTIC_FALLBACK_RADIO).reported).toBe(false);
  });
});

describe("resolveAirtimeBudget", () => {
  it("defaults to 9% of one hour (324 s)", () => {
    expect(budget).toEqual(AIRTIME_BUDGET_DEFAULTS);
    expect(airtimeBudgetMs(budget)).toBe(324_000);
  });

  it("ignores out-of-range values", () => {
    expect(resolveAirtimeBudget({ dutyCyclePercent: 0, windowMs: 1_000 })).toEqual(AIRTIME_BUDGET_DEFAULTS);
    expect(resolveAirtimeBudget({ dutyCyclePercent: 5, windowMs: 600_000, enabled: false })).toEqual({
      ...AIRTIME_BUDGET_DEFAULTS,
      enabled: false,
      dutyCyclePercent: 5,
      windowMs: 600_000,
    });
  });
});

describe("assertAirtimeBudget", () => {
  afterEach(() => {
    clearAirtimeState();
    setAirtimePersistDirForTests(undefined);
  });

  it("charges up to the budget, then refuses the whole message without charging it", () => {
    const now = 1_000_000_000;
    // 324 s budget: 160 packets of 2 s fit, the 163rd would not.
    for (let i = 0; i < 162; i += 1) {
      assertAirtimeBudget({ ...base, packetMs: [2_000], now: now + i });
    }
    expect(airtimeUsedMs("default", budget, now + 200)).toBe(324_000);
    let error: unknown;
    try {
      assertAirtimeBudget({ ...base, packetMs: [500, 500], now: now + 500 });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(SendRateLimitExceededError);
    expect((error as Error).message).toMatch(/airtime budget reached: 324\.0 s on air.*9% duty cycle/);
    // The first charge ages out one window after it was made.
    expect((error as SendRateLimitExceededError).retryAfterMs).toBe(now + 3_600_000 - (now + 500));
    expect(airtimeUsedMs("default", budget, now + 500)).toBe(324_000);
  });

  it("frees budget as charges age out of the window", () => {
    const now = 2_000_000_000;
    assertAirtimeBudget({ ...base, packetMs: [324_000], now });
    expect(() => assertAirtimeBudget({ ...base, packetMs: [1], now: now + 1 })).toThrow(SendRateLimitExceededError);
    expect(() => assertAirtimeBudget({ ...base, packetMs: [1], now: now + 3_600_001 })).not.toThrow();
  });

  it("does nothing when disabled", () => {
    const off = resolveAirtimeBudget({ enabled: false });
    expect(() => assertAirtimeBudget({ ...base, budget: off, packetMs: [10_000_000] })).not.toThrow();
  });

  it("keeps accounts apart", () => {
    assertAirtimeBudget({ ...base, packetMs: [324_000], now: 5 });
    expect(() => assertAirtimeBudget({ ...base, accountId: "other", packetMs: [1_000], now: 6 })).not.toThrow();
  });
});

describe("airtime persistence", () => {
  let dir: string | undefined;
  afterEach(() => {
    clearAirtimeState();
    setAirtimePersistDirForTests(undefined);
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("survives a restart (in-memory state dropped) in a 0600 file", () => {
    dir = mkdtempSync(join(tmpdir(), "meshtastic-airtime-"));
    setAirtimePersistDirForTests(dir);
    const now = Date.now();
    assertAirtimeBudget({ ...base, packetMs: [300_000], now });
    const file = join(dir, "meshtastic-airtime-default.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, charges: [[now, 300_000]] });

    clearAirtimeState();
    expect(airtimeUsedMs("default", budget, now + 1)).toBe(300_000);
    expect(() => assertAirtimeBudget({ ...base, packetMs: [30_000], now: now + 2 })).toThrow(
      SendRateLimitExceededError,
    );
  });

  it("starts empty on a corrupt file and drops bad or future entries", () => {
    dir = mkdtempSync(join(tmpdir(), "meshtastic-airtime-"));
    setAirtimePersistDirForTests(dir);
    const now = Date.now();
    writeFileSync(join(dir, "meshtastic-airtime-default.json"), "{not json");
    expect(airtimeUsedMs("default", budget, now)).toBe(0);

    clearAirtimeState();
    writeFileSync(
      join(dir, "meshtastic-airtime-default.json"),
      JSON.stringify({ version: 1, charges: [[now, 1_000], ["x", 5], [now, -1], [now + 10 * 3_600_000, 9_000]] }),
    );
    expect(airtimeUsedMs("default", budget, now)).toBe(1_000);
  });

  it("logs a failed write and keeps the in-memory budget", () => {
    dir = mkdtempSync(join(tmpdir(), "meshtastic-airtime-"));
    // A file where the directory should be makes every write fail.
    const blocked = join(dir, "blocked");
    writeFileSync(blocked, "");
    setAirtimePersistDirForTests(blocked);
    const log = vi.fn();
    assertAirtimeBudget({ ...base, packetMs: [324_000], now: 7, log });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/state write failed/));
    expect(() => assertAirtimeBudget({ ...base, packetMs: [1], now: 8 })).toThrow(SendRateLimitExceededError);
  });
});

describe("effectiveSendRateLimitConfig", () => {
  afterEach(() => clearAirtimeState());

  it("derives the DM packet limit from the airtime budget: 26 per 10 min on LongFast", () => {
    const airtime = resolveAccountAirtime("default", undefined);
    expect(packetsThatFit(budget, 600_000, meshtasticPacketMs(200, MESHTASTIC_FALLBACK_RADIO))).toBe(26);
    expect(effectiveSendRateLimitConfig({ sendRateLimit: undefined, airtime, chunkLimitBytes: 200 })).toEqual({
      enabled: true,
      maxSends: 26,
      windowMs: 600_000,
      groupMaxSends: 3,
    });
  });

  it("follows the node's reported preset (LongSlow allows far fewer packets)", () => {
    setAccountRadio("default", meshtasticRadioFromLoraConfig({ modemPreset: 1 }));
    const airtime = resolveAccountAirtime("default", undefined);
    expect(airtime.reported).toBe(true);
    expect(effectiveSendRateLimitConfig({ sendRateLimit: undefined, airtime, chunkLimitBytes: 200 }).maxSends).toBe(3);
  });

  it("keeps an explicit maxSends, and the fixed 20 when the airtime budget is off", () => {
    const airtime = resolveAccountAirtime("default", undefined);
    expect(effectiveSendRateLimitConfig({ sendRateLimit: { maxSends: 5 }, airtime, chunkLimitBytes: 200 }).maxSends).toBe(5);
    const off = resolveAccountAirtime("default", { enabled: false });
    expect(effectiveSendRateLimitConfig({ sendRateLimit: undefined, airtime: off, chunkLimitBytes: 200 }).maxSends).toBe(20);
  });
});
