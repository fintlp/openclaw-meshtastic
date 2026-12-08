import {
  getAccountRadio,
  packetsThatFit,
  resolveAirtimeBudget,
  type AirtimeBudgetConfig,
  type LoraRadio,
  type ResolvedAirtimeBudget,
} from "./airtime.js";
import { MESHTASTIC_FALLBACK_RADIO, meshtasticPacketMs } from "./lora-radio.js";
import { resolveSendRateLimitConfig, type SendRateLimitConfig } from "./rate-limit.js";

/**
 * Glue between the airtime budget and the packet-count limits.
 *
 * With the airtime budget on (the default), the account packet limit
 * (sendRateLimit.maxSends) is no longer a fixed 20: it is the number of
 * full-size packets that fit in the duty-cycle share of its window on the
 * node's radio settings, so the bot is paced evenly and never bursts its
 * whole hourly budget at once. An explicit sendRateLimit.maxSends still
 * wins. The airtime budget itself is the hard hourly cap.
 */

export type AccountAirtime = {
  budget: ResolvedAirtimeBudget;
  radio: LoraRadio;
  /** True once the node has reported its LoRa settings. */
  reported: boolean;
};

export function resolveAccountAirtime(accountId: string, airtimeBudget: unknown): AccountAirtime {
  const budget = resolveAirtimeBudget(airtimeBudget as AirtimeBudgetConfig | undefined);
  const { radio, reported } = getAccountRadio(accountId, MESHTASTIC_FALLBACK_RADIO);
  return { budget, radio, reported };
}

/** Time on air of one full-size text packet at the configured chunk limit. */
export function fullPacketMs(radio: LoraRadio, chunkLimitBytes: number): number {
  return meshtasticPacketMs(chunkLimitBytes, radio);
}

function hasExplicitMaxSends(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") {
    return false;
  }
  const value = (raw as { maxSends?: unknown }).maxSends;
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/**
 * The account send limit in force: the configured values, with maxSends
 * derived from the airtime budget unless it is set explicitly.
 */
export function effectiveSendRateLimitConfig(params: {
  sendRateLimit: unknown;
  airtime: AccountAirtime;
  chunkLimitBytes: number;
}): SendRateLimitConfig {
  const base = resolveSendRateLimitConfig(params.sendRateLimit as Record<string, unknown> | undefined);
  if (!params.airtime.budget.enabled || hasExplicitMaxSends(params.sendRateLimit)) {
    return base;
  }
  return {
    ...base,
    maxSends: packetsThatFit(
      params.airtime.budget,
      base.windowMs,
      fullPacketMs(params.airtime.radio, params.chunkLimitBytes),
    ),
  };
}
