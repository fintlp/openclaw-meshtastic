import { buildDashboardAccount, type DashboardAccountInput } from "./dashboard.js";
import type { StationHistorySample } from "./station-history.js";

/** The radio reports its own counters about every 15 minutes; older ones are left out. */
const LOCAL_STATS_MAX_AGE_S = 2 * 3600;

/** The numbers saved per hour. Same source as the dashboard, so both always agree. Counts and own radio only. */
export function collectStationHistory(input: DashboardAccountInput, nowMs: number): StationHistorySample | undefined {
  const account = buildDashboardAccount(input, 1, nowMs);
  if (!account.selfId) {
    return undefined; // the radio has not told us anything yet
  }
  const { stations, own, airtime } = account;
  const reported = own?.localStats;
  const local = reported && nowMs / 1000 - reported.at <= LOCAL_STATS_MAX_AGE_S ? reported : undefined;
  return {
    gauges: {
      known: stations.total,
      heard1h: stations.heard1h,
      heard24h: stations.heard24h,
      direct24h: stations.byHops24h["0"] ?? 0,
      mqtt24h: stations.mqtt24h,
      snrMedian24h: stations.snr24h.median,
      channelPercent: local?.channelUtilization ?? airtime.channelPercent,
      txPercent: local?.airUtilTx ?? airtime.nodeTxPercent,
      noiseFloorDbm: local?.noiseFloor,
      batteryPercent: own?.batteryLevel,
    },
    // The firmware's numPacketsRx counts good and bad packets together.
    counters: { rx: local?.numPacketsRx, rxBad: local?.numPacketsRxBad, tx: local?.numPacketsTx },
    uptimeS: local?.uptimeSeconds,
  };
}
