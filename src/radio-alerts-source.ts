import { readLiveNode } from "./node-book.js";
import { formatMeshtasticNodeId } from "./normalize.js";
import { cleanRadioAlertLabel, type BatteryReading, type RadioAlertPolicy, type RadioAlertsConfig, type RadioReadings } from "./radio-alerts.js";

/** Nodes send their battery level every few hours at most; an older one says nothing about now. */
const BATTERY_MAX_AGE_S = 24 * 3600;

export type MeshtasticRadioAlertsConfig = Omit<RadioAlertsConfig, "watchNodes"> & {
  batteryLowPercent?: number;
  watchNodes?: Array<{ id: string; label?: string; quietHours?: number; batteryLowPercent?: number }>;
};

export function resolveRadioAlertPolicy(config: MeshtasticRadioAlertsConfig = {}): RadioAlertPolicy {
  const low = config.batteryLowPercent ?? 20;
  return {
    noiseRiseDb: config.noiseRiseDb ?? 6,
    noiseLimitDbm: config.noiseLimitDbm ?? -95,
    receptionDropPercent: config.receptionDropPercent ?? 50,
    quietHours: config.quietHours ?? 24,
    reminderDays: config.reminderDays ?? 7,
    // 101 percent means the node runs on external power.
    battery: { low, okFor: (limit) => Math.min(100, limit + 10), confirm: 1, unit: "%", format: (value) => `${Math.round(value)} %` },
  };
}

type Metrics = NonNullable<ReturnType<typeof readLiveNode>>["deviceMetrics"];

/** Live readings only: what the radio replays on connect has no time and can be weeks old. */
function battery(metrics: Metrics, nowMs: number): BatteryReading | undefined {
  if (metrics?.batteryLevel === undefined || metrics.at === undefined || nowMs / 1000 - metrics.at > BATTERY_MAX_AGE_S) {
    return undefined;
  }
  return { value: metrics.batteryLevel, at: metrics.at };
}

/** From the node list in memory. Nothing is asked for on air. */
export function collectRadioReadings(
  accountId: string,
  config: MeshtasticRadioAlertsConfig | undefined,
  nowMs: number,
): RadioReadings {
  const nodes = new Map<string, RadioReadings["nodes"][number]>();
  for (const { id, label, quietHours, batteryLowPercent } of config?.watchNodes ?? []) {
    const num = Number.parseInt(id.replace(/^!/, ""), 16); // the config schema only lets !xxxxxxxx through
    const record = readLiveNode(accountId, num);
    const shortId = formatMeshtasticNodeId(num);
    nodes.set(shortId, {
      id: shortId,
      label: cleanRadioAlertLabel(label),
      heardMark: record?.lastHeard || undefined,
      battery: battery(record?.deviceMetrics, nowMs),
      quietHours,
      batteryLow: batteryLowPercent,
    });
  }
  return { ownBattery: battery(readLiveNode(accountId)?.deviceMetrics, nowMs), nodes: [...nodes.values()] };
}
