import { airtimeBudgetMs, airtimeUsedMs, getAccountRadio, getNodeAirtime, resolveAirtimeBudget, type AirtimeBudgetConfig } from "./airtime.js";
import { readLinkState } from "./link-state.js";
import { readRadioAlertState, radioWarningsView, type RadioWarnings } from "./radio-alerts.js";
import { collectRadioReadings, resolveRadioAlertPolicy, type MeshtasticRadioAlertsConfig } from "./radio-alerts-source.js";
import { reportCredit, type ReportCredit } from "./credit.js";
import { statSync } from "node:fs";
import { getGroupLogPath, readGroupLogEntries, type GroupLogEntry } from "./group-log.js";
import { MESHTASTIC_FALLBACK_RADIO } from "./lora-radio.js";
import { buildNodeBook, readNodeBook, type MeshtasticNodeBookFile, type MeshtasticNodeRecord } from "./node-book.js";
import { packetKinds, type PacketKinds } from "./packet-kinds.js";
import { readStationHistory, resolveStationHistoryDays, stationHistoryDays, type StationHistoryDay } from "./station-history.js";

/**
 * Read-only dashboard feed (B-50).
 *
 * One bounded JSON snapshot per call, built from data the plugin already
 * keeps: the node book (current state, incl. the own radio's LocalStats), the
 * airtime ledger, the group log and, when switched on, the station history.
 * It is exposed as a gateway method with operator.read scope and declared as
 * a dashboard data binding in openclaw.plugin.json, so a pinned Control UI
 * widget can refresh it without a model turn.
 *
 * Privacy: no positions, no public keys, no message text. Counts, names,
 * roles, SNR, hops and battery only. Nothing here can transmit on the mesh.
 */

export const DASHBOARD_METHOD = "meshtastic.dashboard.snapshot";
export const DASHBOARD_MAX_NODES = 50;
export const DASHBOARD_MAX_HOURS = 168;
export const DASHBOARD_MAX_HISTORY_DAYS = 90;
const DEFAULT_HISTORY_DAYS = 30;
const TOP_SENDERS = 5;
const MAX_CHANNELS = 16;
const HOUR_S = 3600;
const DAY_S = 24 * HOUR_S;

export type DashboardAccountInput = {
  accountId: string;
  name?: string;
  airtimeBudget?: unknown;
  groupMonitorMode?: string;
  groupLogRetentionHours?: number;
  stationHistoryDays?: number;
  radioAlerts?: MeshtasticRadioAlertsConfig;
  reportFooter?: boolean;
};

export type DashboardNodeRow = {
  id: string;
  name: string;
  shortName: string;
  role: string | null;
  hwModel: string | null;
  self: boolean;
  lastHeard: number;
  snr?: number;
  hopsAway?: number;
  viaMqtt: boolean;
  batteryLevel?: number;
  voltage?: number;
  channelUtilization?: number;
  airUtilTx?: number;
};

export type DashboardAccount = {
  accountId: string;
  name?: string;
  selfId: string | null;
  own?: {
    name: string;
    batteryLevel?: number;
    voltage?: number;
    channelUtilization?: number;
    airUtilTx?: number;
    uptimeSeconds?: number;
    /** LoRa spreading factor, once the radio has told its settings. It says how weak a signal it can still read. */
    spreadingFactor?: number;
    localStats?: MeshtasticNodeRecord["localStats"];
  };
  stations: {
    total: number;
    heard1h: number;
    heard24h: number;
    radio24h: number;
    mqtt24h: number;
    withPosition: number;
    byRole24h: Record<string, number>;
    byHops24h: Record<string, number>;
    snr24h: { min?: number; median?: number; max?: number };
  };
  airtime: {
    budgetEnabled: boolean;
    botUsedMs: number;
    botBudgetMs: number;
    windowMs: number;
    nodeTxPercent?: number;
    channelPercent?: number;
    measuredAt?: number;
  };
  groupLog: {
    mode: string;
    retentionHours: number;
    entries: number;
    oldest?: string;
    newest?: string;
    /** Messages per hour, oldest first; the last bucket is the current hour. */
    perHour: number[];
    perChannel: Array<{ channel: string; count: number }>;
    topSenders: Array<{ name: string; count: number }>;
  };
  /** Packets of the last 24 hours by kind, counts only. Absent until the first one. */
  packetKinds?: PacketKinds;
  /** Connection between the gateway and the radio; missing until the first connect. */
  link?: { connected: boolean; since?: string; restarts?: number };
  /** Hourly lines of the station history inside `hours`, oldest first; `days` 0 = off. Only in the dashboard feed. */
  history?: { days: number; rows: Array<{ ts: string; gauges: Record<string, number> }> };
  /** Open and past radio warnings. Only in the dashboard feed. */
  warnings?: RadioWarnings;
  /** Daily numbers, only when stationHistoryDays is on. */
  stationHistory?: { retentionDays: number; days: StationHistoryDay[] };
  nodes: DashboardNodeRow[];
};

export type DashboardSnapshot = {
  version: 1;
  generatedAt: string;
  hours: number;
  accounts: DashboardAccount[];
  /** Footer credit for reports, the widget and maps; absent when reportFooter is false. */
  credit?: ReportCredit;
};

function median(values: number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function round1(value: number | undefined): number | undefined {
  return value === undefined || !Number.isFinite(value) ? undefined : Math.round(value * 10) / 10;
}

function loadBook(accountId: string): MeshtasticNodeBookFile | undefined {
  try {
    const live = buildNodeBook(accountId);
    if (live.totalNodes > 0) {
      return live;
    }
  } catch {
    // fall through to the persisted copy
  }
  try {
    return readNodeBook(accountId);
  } catch {
    return undefined;
  }
}

function nodeRow(n: MeshtasticNodeRecord): DashboardNodeRow {
  const row: DashboardNodeRow = {
    id: n.id,
    name: n.name,
    shortName: n.shortName,
    role: n.role,
    hwModel: n.hwModel,
    self: n.self,
    lastHeard: n.lastHeard,
    viaMqtt: n.viaMqtt,
  };
  if (n.snr !== undefined) row.snr = round1(n.snr);
  if (n.hopsAway !== undefined) row.hopsAway = n.hopsAway;
  const m = n.deviceMetrics;
  if (m?.batteryLevel !== undefined) row.batteryLevel = m.batteryLevel;
  if (m?.voltage !== undefined) row.voltage = round1(m.voltage);
  if (m?.channelUtilization !== undefined) row.channelUtilization = round1(m.channelUtilization);
  if (m?.airUtilTx !== undefined) row.airUtilTx = round1(m.airUtilTx);
  return row;
}

function stationStats(book: MeshtasticNodeBookFile | undefined, nowS: number): DashboardAccount["stations"] {
  const nodes = (book?.nodes ?? []).filter((n) => !n.self);
  const recent = nodes.filter((n) => n.lastHeard > 0 && nowS - n.lastHeard <= DAY_S);
  const byRole: Record<string, number> = {};
  const byHops: Record<string, number> = {};
  const snrs: number[] = [];
  for (const n of recent) {
    const role = n.role ?? "unknown";
    byRole[role] = (byRole[role] ?? 0) + 1;
    const hops = n.viaMqtt ? "mqtt" : n.hopsAway === undefined ? "unknown" : String(Math.min(n.hopsAway, 7));
    byHops[hops] = (byHops[hops] ?? 0) + 1;
    if (!n.viaMqtt && typeof n.snr === "number" && Number.isFinite(n.snr)) {
      snrs.push(n.snr);
    }
  }
  return {
    total: nodes.length,
    heard1h: nodes.filter((n) => n.lastHeard > 0 && nowS - n.lastHeard <= HOUR_S).length,
    heard24h: recent.length,
    radio24h: recent.filter((n) => !n.viaMqtt).length,
    mqtt24h: recent.filter((n) => n.viaMqtt).length,
    withPosition: nodes.filter((n) => n.lat !== undefined).length,
    byRole24h: byRole,
    byHops24h: byHops,
    snr24h: {
      min: snrs.length ? round1(Math.min(...snrs)) : undefined,
      median: round1(median(snrs)),
      max: snrs.length ? round1(Math.max(...snrs)) : undefined,
    },
  };
}

type GroupLogAggregate = Omit<DashboardAccount["groupLog"], "mode" | "retentionHours">;

type GroupLogCacheEntry = { mtimeMs: number; size: number; hours: number; currentHour: number; value: GroupLogAggregate };

/**
 * Parsed per-hour aggregate, one entry per group log path. Reused while the
 * file is unchanged (same mtime and size) and the hour bucket and window are
 * the same, so a pinned widget does not re-read and re-parse the whole log
 * on every refresh.
 */
const groupLogCache = new Map<string, GroupLogCacheEntry>();
const GROUP_LOG_CACHE_MAX = 32;
let groupLogReads = 0;

/** @internal */
export function resetDashboardCacheForTests(): void {
  groupLogCache.clear();
  groupLogReads = 0;
}

/** @internal Number of times the group log was read and parsed. */
export function dashboardGroupLogReadsForTests(): number {
  return groupLogReads;
}

/** A log row is used only if every field the dashboard touches has the right type. */
function isUsableLogRow(e: unknown): e is GroupLogEntry {
  if (!e || typeof e !== "object") return false;
  const r = e as Record<string, unknown>;
  if (typeof r.ts !== "string" || typeof r.channel !== "string") return false;
  if (r.name !== undefined && typeof r.name !== "string") return false;
  if (typeof r.from !== "string") return false;
  return true;
}

function aggregateGroupLog(rows: unknown[], hours: number, currentHour: number): GroupLogAggregate {
  const perHour = new Array<number>(hours).fill(0);
  const channels = new Map<string, number>();
  const senders = new Map<string, number>();
  let entries = 0;
  let oldest: number | undefined;
  let newest: number | undefined;
  for (const e of rows) {
    // The dashboard counts messages; reactions are not messages.
    if (!isUsableLogRow(e) || e.kind === "reaction") {
      continue;
    }
    const t = Date.parse(e.ts);
    if (!Number.isFinite(t)) {
      continue;
    }
    entries += 1;
    oldest = oldest === undefined || t < oldest ? t : oldest;
    newest = newest === undefined || t > newest ? t : newest;
    const idx = hours - 1 - (currentHour - Math.floor(t / 3_600_000));
    if (idx >= 0 && idx < hours) {
      perHour[idx]! += 1;
      channels.set(e.channel, (channels.get(e.channel) ?? 0) + 1);
      const who = e.name?.trim() || e.from;
      senders.set(who, (senders.get(who) ?? 0) + 1);
    }
  }
  const top = (m: Map<string, number>, n: number) =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, n);
  return {
    entries,
    oldest: oldest !== undefined ? new Date(oldest).toISOString() : undefined,
    newest: newest !== undefined ? new Date(newest).toISOString() : undefined,
    perHour,
    perChannel: top(channels, MAX_CHANNELS).map(([channel, count]) => ({ channel, count })),
    topSenders: top(senders, TOP_SENDERS).map(([name, count]) => ({ name, count })),
  };
}

function cachedGroupLogAggregate(accountId: string, hours: number, nowMs: number): GroupLogAggregate {
  const currentHour = Math.floor(nowMs / 3_600_000);
  let path: string;
  let mtimeMs: number;
  let size: number;
  try {
    path = getGroupLogPath(accountId);
    const st = statSync(path);
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    return aggregateGroupLog([], hours, currentHour);
  }
  const hit = groupLogCache.get(path);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size && hit.hours === hours && hit.currentHour === currentHour) {
    return hit.value;
  }
  let rows: unknown[] = [];
  try {
    groupLogReads += 1;
    rows = readGroupLogEntries(accountId === "default" ? undefined : accountId);
  } catch {
    rows = [];
  }
  const value = aggregateGroupLog(rows, hours, currentHour);
  if (!groupLogCache.has(path) && groupLogCache.size >= GROUP_LOG_CACHE_MAX) {
    groupLogCache.clear();
  }
  groupLogCache.set(path, { mtimeMs, size, hours, currentHour, value });
  return value;
}

function groupLogStats(input: DashboardAccountInput, hours: number, nowMs: number): DashboardAccount["groupLog"] {
  const agg = cachedGroupLogAggregate(input.accountId, hours, nowMs);
  return {
    mode: input.groupMonitorMode ?? "digest",
    retentionHours: input.groupLogRetentionHours ?? 72,
    entries: agg.entries,
    oldest: agg.oldest,
    newest: agg.newest,
    perHour: [...agg.perHour],
    perChannel: agg.perChannel.map((c) => ({ ...c })),
    topSenders: agg.topSenders.map((t) => ({ ...t })),
  };
}

function airtimeStats(input: DashboardAccountInput, nowMs: number): DashboardAccount["airtime"] {
  const budget = resolveAirtimeBudget(input.airtimeBudget as AirtimeBudgetConfig | undefined);
  let used = 0;
  try {
    used = airtimeUsedMs(input.accountId, budget, nowMs);
  } catch {
    used = 0;
  }
  const node = getNodeAirtime(input.accountId);
  return {
    budgetEnabled: budget.enabled,
    botUsedMs: Math.round(used),
    botBudgetMs: Math.round(airtimeBudgetMs(budget)),
    windowMs: budget.windowMs,
    nodeTxPercent: round1(node?.txPercent),
    channelPercent: round1(node?.channelPercent),
    measuredAt: node?.at,
  };
}

/** Clamp the requested history window to whole hours in [1, DASHBOARD_MAX_HOURS]. */
export function resolveDashboardHours(raw: unknown, fallback = 72): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(DASHBOARD_MAX_HOURS, Math.max(1, Math.floor(n)));
}

/** Clamp the requested number of history days to whole days in [1, DASHBOARD_MAX_HISTORY_DAYS]. */
export function resolveHistoryDays(raw: unknown): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.min(DASHBOARD_MAX_HISTORY_DAYS, Math.max(1, Math.floor(n))) : DEFAULT_HISTORY_DAYS;
}

function stationHistory(input: DashboardAccountInput, days: number, nowMs: number): DashboardAccount["stationHistory"] {
  const retentionDays = resolveStationHistoryDays(input.stationHistoryDays);
  if (retentionDays === 0) {
    return undefined;
  }
  let rows: StationHistoryDay[] = [];
  try {
    rows = stationHistoryDays(input.accountId, days, nowMs);
  } catch {
    rows = [];
  }
  return { retentionDays, days: rows };
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function hourlyHistory(input: DashboardAccountInput, hours: number, nowMs: number): NonNullable<DashboardAccount["history"]> {
  const days = resolveStationHistoryDays(input.stationHistoryDays);
  const inWindow = ({ ts }: { ts: string }) => {
    const age = nowMs - Date.parse(ts);
    return age <= hours * HOUR_S * 1000 && age >= -HOUR_S * 1000;
  };
  const rows = days > 0 ? safe(() => readStationHistory(input.accountId).filter(inWindow), []) : [];
  return { days, rows: rows.map(({ ts, gauges }) => ({ ts, gauges })) };
}

function warnings(input: DashboardAccountInput, nowMs: number): RadioWarnings {
  const config = input.radioAlerts;
  const policy = resolveRadioAlertPolicy(config);
  const off = () => radioWarningsView(undefined, { nodes: [] }, policy);
  return config?.enabled === true
    ? safe(
        () => radioWarningsView(readRadioAlertState(input.accountId), collectRadioReadings(input.accountId, config, nowMs), policy),
        { ...off(), enabled: true },
      )
    : off();
}

export function buildDashboardAccount(input: DashboardAccountInput, hours: number, nowMs: number, historyDays?: number): DashboardAccount {
  const nowS = Math.floor(nowMs / 1000);
  const book = loadBook(input.accountId);
  const self = book?.nodes.find((n) => n.self);
  const account: DashboardAccount = {
    accountId: input.accountId,
    selfId: book?.selfId ?? null,
    stations: stationStats(book, nowS),
    airtime: airtimeStats(input, nowMs),
    groupLog: groupLogStats(input, hours, nowMs),
    nodes: (book?.nodes ?? []).slice(0, DASHBOARD_MAX_NODES).map(nodeRow),
  };
  if (input.name) account.name = input.name;
  const kinds = packetKinds(input.accountId, nowMs);
  if (kinds) account.packetKinds = kinds;
  if (historyDays !== undefined) {
    const history = stationHistory(input, historyDays, nowMs);
    if (history) account.stationHistory = history;
    account.history = hourlyHistory(input, hours, nowMs);
    account.warnings = warnings(input, nowMs);
  }
  const link = readLinkState(input.accountId);
  if (link) account.link = link;
  if (self) {
    const m = self.deviceMetrics;
    const { radio, reported } = getAccountRadio(input.accountId, MESHTASTIC_FALLBACK_RADIO);
    account.own = {
      name: self.name,
      batteryLevel: m?.batteryLevel,
      voltage: round1(m?.voltage),
      channelUtilization: round1(m?.channelUtilization ?? self.localStats?.channelUtilization),
      airUtilTx: round1(m?.airUtilTx ?? self.localStats?.airUtilTx),
      uptimeSeconds: m?.uptimeSeconds ?? self.localStats?.uptimeSeconds,
      spreadingFactor: reported ? radio.spreadingFactor : undefined,
      localStats: self.localStats ? { ...self.localStats } : undefined,
    };
  }
  return account;
}

export function buildDashboardSnapshot(
  accounts: DashboardAccountInput[],
  opts: { hours?: unknown; historyDays?: unknown; accountId?: unknown; now?: number } = {},
): DashboardSnapshot {
  const nowMs = opts.now ?? Date.now();
  const hours = resolveDashboardHours(opts.hours);
  const wanted = typeof opts.accountId === "string" && opts.accountId ? opts.accountId : undefined;
  const selected = wanted ? accounts.filter((a) => a.accountId === wanted) : accounts;
  const snapshot: DashboardSnapshot = {
    version: 1,
    generatedAt: new Date(nowMs).toISOString(),
    hours,
    accounts: selected.map((a) => buildDashboardAccount(a, hours, nowMs, resolveHistoryDays(opts.historyDays))),
  };
  const credit = reportCredit(selected);
  if (credit) snapshot.credit = credit;
  return snapshot;
}
