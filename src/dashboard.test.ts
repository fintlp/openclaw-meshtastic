import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAccountRadio } from "./airtime.js";
import { dashboardAccountsFromConfig, handleDashboardRequest } from "./dashboard-method.js";
import {
  buildDashboardSnapshot,
  dashboardGroupLogReadsForTests,
  DASHBOARD_MAX_HOURS,
  resetDashboardCacheForTests,
  resolveDashboardHours,
  resolveHistoryDays,
} from "./dashboard.js";
import { resetGroupLogStateForTests, setGroupLogPathForTests } from "./group-log.js";
import { MESHTASTIC_FALLBACK_RADIO } from "./lora-radio.js";
import { recordNodeInfo, recordTelemetry, resetNodeBookForTests, setNodeBookPathForTests, setNodeBookSelf } from "./node-book.js";
import { countPacket, resetPacketKindsForTests } from "./packet-kinds.js";
import { collectStationHistory } from "./station-history-source.js";
import { getRadioAlertStatePath, emptyRadioAlertState, setRadioAlertsDirForTests } from "./radio-alerts.js";
import { noteLinkState, resetLinkStateForTests } from "./link-state.js";
import { recordStationHistory, setStationHistoryPathForTests } from "./station-history.js";

const ACCT = "default";
const NOW_MS = Date.parse("2026-01-10T12:30:00Z");
const NOW_S = Math.floor(NOW_MS / 1000);
let dir: string;

beforeEach(() => {
  resetDashboardCacheForTests();
  resetNodeBookForTests();
  resetGroupLogStateForTests();
  dir = mkdtempSync(join(tmpdir(), "meshtastic-dashboard-"));
  setNodeBookPathForTests(join(dir, "nodes.json"));
  setGroupLogPathForTests(join(dir, "group.jsonl"));
});

afterEach(() => {
  resetNodeBookForTests();
  resetGroupLogStateForTests();
  setNodeBookPathForTests(undefined);
  setGroupLogPathForTests(undefined);
  rmSync(dir, { recursive: true, force: true });
});

function seedNodes() {
  recordNodeInfo(ACCT, {
    num: 1,
    user: { longName: "Gateway", shortName: "GW", role: 0 },
    lastHeard: NOW_S,
    deviceMetrics: { batteryLevel: 101, voltage: 5.1, channelUtilization: 8.25, airUtilTx: 1.5, uptimeSeconds: 600 },
  });
  setNodeBookSelf(ACCT, 1);
  recordNodeInfo(ACCT, {
    num: 2,
    user: { longName: "Hilltop", shortName: "HILL", role: 2 },
    position: { latitudeI: 514779000, longitudeI: -15000 },
    lastHeard: NOW_S - 600,
    snr: 6.25,
    hopsAway: 1,
    deviceMetrics: { batteryLevel: 80 },
  });
  recordNodeInfo(ACCT, { num: 3, user: { longName: "Far", shortName: "FAR" }, lastHeard: NOW_S - 5 * 3600, snr: -12, hopsAway: 3 });
  recordNodeInfo(ACCT, { num: 4, user: { longName: "Broker", shortName: "MQ" }, lastHeard: NOW_S - 300, viaMqtt: true });
  recordNodeInfo(ACCT, { num: 5, user: { longName: "Old", shortName: "OLD" }, lastHeard: NOW_S - 3 * 86400 });
}

describe("dashboard snapshot", () => {
  it("summarises stations without positions or keys", () => {
    seedNodes();
    const snap = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS });
    const a = snap.accounts[0]!;
    expect(a.selfId).toBe("!00000001");
    expect(a.own).toMatchObject({ name: "Gateway", batteryLevel: 101, channelUtilization: 8.3 });
    expect(a.stations).toMatchObject({ total: 4, heard1h: 2, heard24h: 3, radio24h: 2, mqtt24h: 1, withPosition: 1 });
    expect(a.stations.byHops24h).toEqual({ "1": 1, "3": 1, mqtt: 1 });
    expect(a.stations.snr24h).toEqual({ min: -12, median: -2.9, max: 6.3 });
    const json = JSON.stringify(snap);
    expect(json).not.toMatch(/"lat"|"lon"|publicKey/);
    expect(a.nodes.find((n) => n.id === "!00000002")?.batteryLevel).toBe(80);
  });

  it("buckets the group log per hour and ranks senders, never exposing text", () => {
    const lines = [
      { ts: "2026-01-10T12:05:00Z", channel: "channel:0", from: "!00000002", name: "Hilltop", text: "secret one" },
      { ts: "2026-01-10T12:10:00Z", channel: "channel:0", from: "!00000002", name: "Hilltop", text: "secret two" },
      { ts: "2026-01-10T10:59:00Z", channel: "channel:1", from: "!00000003", text: "secret three" },
      { ts: "2026-01-01T00:00:00Z", channel: "channel:0", from: "!00000003", text: "too old" },
      "not json",
    ];
    writeFileSync(join(dir, "group.jsonl"), lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
    const a = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS, hours: 3 }).accounts[0]!;
    expect(a.groupLog.perHour).toEqual([1, 0, 2]);
    expect(a.groupLog.entries).toBe(4);
    expect(a.groupLog.topSenders).toEqual([
      { name: "Hilltop", count: 2 },
      { name: "!00000003", count: 1 },
    ]);
    expect(a.groupLog.perChannel).toEqual([
      { channel: "channel:0", count: 2 },
      { channel: "channel:1", count: 1 },
    ]);
    expect(JSON.stringify(a)).not.toContain("secret");
  });

  it("clamps the history window and filters by account", () => {
    expect(resolveDashboardHours(undefined)).toBe(72);
    expect(resolveDashboardHours("abc")).toBe(72);
    expect(resolveDashboardHours(0)).toBe(1);
    expect(resolveDashboardHours(10_000)).toBe(DASHBOARD_MAX_HOURS);
    const snap = buildDashboardSnapshot([{ accountId: ACCT }, { accountId: "b" }], { accountId: "b", now: NOW_MS });
    expect(snap.accounts.map((a) => a.accountId)).toEqual(["b"]);
  });

  it("works with no data at all", () => {
    const a = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS }).accounts[0]!;
    expect(a.stations.total).toBe(0);
    expect(a.groupLog.entries).toBe(0);
    expect(a.groupLog.perHour).toHaveLength(72);
    expect(a.airtime.botBudgetMs).toBe(324_000);
  });
});

describe("dashboard gateway method", () => {
  it("answers with an empty snapshot when the config cannot be loaded", () => {
    let result: { ok: boolean; payload?: unknown } | undefined;
    handleDashboardRequest({}, (ok, payload) => (result = { ok, payload }), () => undefined, NOW_MS);
    expect(result?.ok).toBe(true);
    expect((result?.payload as { accounts: unknown[] }).accounts).toEqual([]);
  });

  it("reports an error instead of throwing", () => {
    let result: { ok: boolean; error?: { code: string } } | undefined;
    handleDashboardRequest(
      {},
      (ok, _payload, error) => (result = { ok, error }),
      () => {
        throw new Error("boom");
      },
      NOW_MS,
    );
    expect(result).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
  });
});

describe("static HTML report", () => {
  it("is self-contained, escapes mesh text and leaves out positions", async () => {
    const { renderDashboardHtml } = await import("./dashboard-report.js");
    recordNodeInfo(ACCT, { num: 9, user: { longName: "<img src=x onerror=alert(1)>", shortName: "\"><b>" }, lastHeard: NOW_S, position: { latitudeI: 514779000, longitudeI: -15000 } });
    const html = renderDashboardHtml(buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS }));
    expect(html).not.toMatch(/<script|<img|https?:\/\/(?!www\.w3\.org|github\.com\/fintlp\/openclaw-meshtastic")/i);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain("51.47");
    expect(Buffer.byteLength(html)).toBeLessThan(60_000);
  });

  it("ends with the credit footer by default, with the installed version", async () => {
    const { renderDashboardHtml } = await import("./dashboard-report.js");
    const { pluginVersion } = await import("./credit.js");
    const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version: string };
    expect(pluginVersion()).toBe(pkg.version);
    const snap = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS });
    expect(snap.credit).toEqual({ plugin: "openclaw-meshtastic", version: pkg.version, url: "https://github.com/fintlp/openclaw-meshtastic" });
    const html = renderDashboardHtml(snap);
    expect(html).toContain(
      `<footer>Generated with <a href="https://github.com/fintlp/openclaw-meshtastic">openclaw-meshtastic v${pkg.version}</a> for OpenClaw by fintlp</footer>`,
    );
  });

  it("leaves the footer out when reportFooter is false", async () => {
    const { renderDashboardHtml } = await import("./dashboard-report.js");
    const snap = buildDashboardSnapshot([{ accountId: ACCT, reportFooter: false }], { now: NOW_MS });
    expect(snap.credit).toBeUndefined();
    expect(renderDashboardHtml(snap)).not.toContain("<footer");
    const viaConfig = dashboardAccountsFromConfig({ channels: { meshtastic: { host: "192.0.2.10", reportFooter: false } } } as never);
    expect(viaConfig[0]?.reportFooter).toBe(false);
  });

  it("writes one 0600 file per configured account selection and replaces it", async () => {
    const { setReportDirForTests } = await import("./dashboard-report.js");
    const { handleReportRequest } = await import("./dashboard-method.js");
    setReportDirForTests(join(dir, "reports"));
    try {
      const cfg = () =>
        ({ channels: { meshtastic: { enabled: true, host: "192.0.2.10", accounts: { second: { enabled: true, host: "192.0.2.11" } } } } }) as never;
      const results: Array<{ ok: boolean; payload?: { path: string; bytes: number } }> = [];
      const push = (ok: boolean, payload?: unknown) => results.push({ ok, payload: payload as never });
      handleReportRequest({}, push, cfg, NOW_MS);
      handleReportRequest({ accountId: "second" }, push, cfg, NOW_MS);
      handleReportRequest({}, push, cfg, NOW_MS);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(readdirSync(join(dir, "reports")).sort()).toEqual(["meshtastic-report.html", "meshtastic-report.second.html"]);
      expect(statSync(results[0]!.payload!.path).mode & 0o777).toBe(0o600);
    } finally {
      setReportDirForTests(undefined);
    }
  });

  it("refuses an unknown accountId and writes nothing", async () => {
    const { setReportDirForTests } = await import("./dashboard-report.js");
    const { handleReportRequest } = await import("./dashboard-method.js");
    setReportDirForTests(join(dir, "reports"));
    try {
      const cfg = () => ({ channels: { meshtastic: { enabled: true, host: "192.0.2.10" } } }) as never;
      const results: Array<{ ok: boolean; error?: { code: string } }> = [];
      const push = (ok: boolean, _payload?: unknown, error?: { code: string; message: string }) => results.push({ ok, error });
      handleReportRequest({ accountId: "../evil" }, push, cfg, NOW_MS);
      handleReportRequest({ accountId: "nobody" }, push, cfg, NOW_MS);
      handleReportRequest({ accountId: 42 }, push, cfg, NOW_MS);
      expect(results).toHaveLength(3);
      for (const r of results) {
        expect(r).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
      }
      let names: string[] = [];
      try {
        names = readdirSync(join(dir, "reports"));
      } catch {
        names = [];
      }
      expect(names).toEqual([]);
    } finally {
      setReportDirForTests(undefined);
    }
  });

  it("uses a random temp name, never follows a link at the old temp path and tightens the folder", async () => {
    const { setReportDirForTests, writeDashboardReport } = await import("./dashboard-report.js");
    const reports = join(dir, "reports");
    mkdirSync(reports, { mode: 0o755 });
    chmodSync(reports, 0o755);
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(reports, "meshtastic-report.html.tmp"));
    setReportDirForTests(reports);
    try {
      const snap = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS });
      const { path } = writeDashboardReport(snap);
      writeDashboardReport(snap);
      expect(readFileSync(victim, "utf8")).toBe("untouched");
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(reports).mode & 0o777).toBe(0o700);
      // only the final file and the planted link; no temp files left behind
      expect(readdirSync(reports).sort()).toEqual(["meshtastic-report.html", "meshtastic-report.html.tmp"]);
    } finally {
      setReportDirForTests(undefined);
    }
  });
});

describe("dashboard group log robustness and cache", () => {
  it("skips malformed group log rows instead of failing the snapshot", () => {
    const lines = [
      '{"ts": "2026-01-10T12:05:00Z", "channel": "channel:0", "from": "!00000002", "text": "ok"}',
      '{"ts": "2026-01-10T12:06:00Z", "channel": "channel:0", "from": "!00000002", "name": 5, "text": "x"}',
      '{"ts": "2026-01-10T12:07:00Z", "channel": null, "from": "!00000002", "text": "x"}',
      '{"ts": 1767960000000, "channel": "channel:0", "from": "!00000002", "text": "x"}',
      '{"ts": "2026-01-10T12:08:00Z", "channel": "channel:0", "from": { "x": 1 }, "text": "x"}',
      "null",
      "42",
      '"just a string"',
      "[1, 2]",
    ];
    writeFileSync(join(dir, "group.jsonl"), lines.join("\n") + "\n");
    const a = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS, hours: 3 }).accounts[0]!;
    expect(a.groupLog.entries).toBe(1);
    expect(a.groupLog.perHour).toEqual([0, 0, 1]);
    expect(a.groupLog.topSenders).toEqual([{ name: "!00000002", count: 1 }]);
  });

  it("re-reads the group log only when it changed or the hour rolled over", () => {
    const path = join(dir, "group.jsonl");
    const row = (ts: string) => JSON.stringify({ ts, channel: "channel:0", from: "!00000002", text: "t" }) + "\n";
    writeFileSync(path, row("2026-01-10T12:05:00Z"));
    const fixed = new Date(NOW_MS - 60_000);
    utimesSync(path, fixed, fixed);
    const snap = (now = NOW_MS) => buildDashboardSnapshot([{ accountId: ACCT }], { now, hours: 3 }).accounts[0]!.groupLog;
    expect(snap().entries).toBe(1);
    expect(snap().entries).toBe(1);
    expect(dashboardGroupLogReadsForTests()).toBe(1);
    // a returned snapshot does not share arrays with the cache
    snap().perHour[2] = 99;
    expect(snap().perHour).toEqual([0, 0, 1]);
    expect(dashboardGroupLogReadsForTests()).toBe(1);

    appendFileSync(path, row("2026-01-10T12:20:00Z"));
    utimesSync(path, fixed, fixed);
    expect(snap().entries).toBe(2);
    expect(dashboardGroupLogReadsForTests()).toBe(2);

    // next hour: same file, new buckets
    expect(snap(NOW_MS + 3_600_000).perHour).toEqual([0, 2, 0]);
    expect(dashboardGroupLogReadsForTests()).toBe(3);
  });
});

describe("dashboard method registration", () => {
  it("registers the snapshot with operator.read and the report with operator.write", async () => {
    const { registerDashboardMethod } = await import("./dashboard-method.js");
    const { DASHBOARD_METHOD } = await import("./dashboard.js");
    const { REPORT_METHOD } = await import("./dashboard-report.js");
    const calls: Array<{ method: string; scope?: string }> = [];
    registerDashboardMethod({
      registerGatewayMethod: (method, _handler, opts) => calls.push({ method, scope: opts?.scope }),
    });
    expect(calls).toEqual([
      { method: DASHBOARD_METHOD, scope: "operator.read" },
      { method: REPORT_METHOD, scope: "operator.write" },
    ]);
  });
});

describe("packets by kind and radio settings in the feed", () => {
  afterEach(() => {
    resetPacketKindsForTests();
    setAccountRadio(ACCT, undefined);
  });

  it("are absent until the radio has told them", () => {
    seedNodes();
    const before = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS }).accounts[0]!;
    expect(before.packetKinds).toBeUndefined();
    expect(before.own!.spreadingFactor).toBeUndefined();
    countPacket(ACCT, "telemetry", NOW_MS - 7_200_000);
    setAccountRadio(ACCT, MESHTASTIC_FALLBACK_RADIO);
    const after = buildDashboardSnapshot([{ accountId: ACCT }], { now: NOW_MS }).accounts[0]!;
    expect(after.packetKinds).toEqual({ sinceS: 7200, counts: { telemetry: 1 } });
    expect(after.own!.spreadingFactor).toBe(MESHTASTIC_FALLBACK_RADIO.spreadingFactor);
  });
});

describe("station history in the feed", () => {
  beforeEach(() => setStationHistoryPathForTests(join(dir, "history.jsonl")));
  afterEach(() => setStationHistoryPathForTests(undefined));

  it("is absent while it is off, and holds daily numbers when it is on", () => {
    seedNodes();
    recordTelemetry(
      ACCT,
      {
        from: 1,
        data: {
          variant: {
            case: "localStats",
            value: { uptimeSeconds: 600, channelUtilization: 8.5, airUtilTx: 1.5, numPacketsTx: 4, numPacketsRx: 50, numPacketsRxBad: 2, noiseFloor: -112 },
          },
        },
      },
      NOW_S,
    );
    const input = { accountId: ACCT };
    recordStationHistory(ACCT, 30, (now) => collectStationHistory(input, now), NOW_MS);
    expect(buildDashboardSnapshot([input], { now: NOW_MS }).accounts[0]!.stationHistory).toBeUndefined();
    const on = buildDashboardSnapshot([{ ...input, stationHistoryDays: 90 }], { now: NOW_MS, historyDays: "7" }).accounts[0]!;
    expect(on.stationHistory).toMatchObject({ retentionDays: 90, days: [{ date: "2026-01-10", samples: 1 }] });
    const gauges = on.stationHistory!.days[0]!.gauges;
    // the same numbers the dashboard shows for this moment
    expect(gauges.heard24h!.max).toBe(on.stations.heard24h);
    expect(gauges.known!.max).toBe(on.stations.total);
  });

  it("saves numbers only: no names, ids, keys or positions", () => {
    seedNodes();
    recordTelemetry(
      ACCT,
      {
        from: 1,
        data: {
          variant: {
            case: "localStats",
            value: { uptimeSeconds: 600, channelUtilization: 8.5, airUtilTx: 1.5, numPacketsTx: 4, numPacketsRx: 50, numPacketsRxBad: 2, noiseFloor: -112 },
          },
        },
      },
      NOW_S,
    );
    recordStationHistory(ACCT, 30, (now) => collectStationHistory({ accountId: ACCT }, now), NOW_MS);
    const saved = JSON.parse(readFileSync(join(dir, "history.jsonl"), "utf8"));
    expect(saved).toEqual({
      ts: "2026-01-10T12:30:00.000Z",
      gauges: {
        known: 4,
        heard1h: 2,
        heard24h: 3,
        direct24h: 0,
        mqtt24h: 1,
        snrMedian24h: -2.9,
        channelPercent: 8.5,
        txPercent: 1.5,
        noiseFloorDbm: -112,
        batteryPercent: 101,
      },
      counters: { rx: 50, rxBad: 2, tx: 4 },
      uptimeS: 600,
    });
  });

  it("saves nothing before the radio has reported itself", () => {
    expect(collectStationHistory({ accountId: ACCT }, NOW_MS)).toBeUndefined();
  });

  it("leaves out own-radio readings that are too old", () => {
    seedNodes();
    recordTelemetry(
      ACCT,
      {
        from: 1,
        data: {
          variant: {
            case: "localStats",
            value: { uptimeSeconds: 600, channelUtilization: 8.5, airUtilTx: 1.5, numPacketsTx: 4, numPacketsRx: 50, numPacketsRxBad: 2, noiseFloor: -112 },
          },
        },
      },
      NOW_S,
    );
    const later = collectStationHistory({ accountId: ACCT }, NOW_MS + 3 * 3_600_000)!;
    expect(later.gauges.noiseFloorDbm).toBeUndefined();
    expect(later.counters!.rx).toBeUndefined();
    expect(later.gauges.known).toBeGreaterThan(0);
  });

  it("clamps the requested days", () => {
    expect([undefined, "", "x", 0, 7.9, 9999].map(resolveHistoryDays)).toEqual([30, 30, 30, 1, 7, 90]);
  });
});

describe("link, hourly history and radio warnings in the feed", () => {
  beforeEach(() => {
    setStationHistoryPathForTests(join(dir, "history.jsonl"));
    setRadioAlertsDirForTests(dir);
  });
  afterEach(() => {
    setStationHistoryPathForTests(undefined);
    setRadioAlertsDirForTests(undefined);
  });
  const feed = (over = {}, hours = 24) =>
    buildDashboardSnapshot([{ accountId: ACCT, ...over }], { now: NOW_MS, hours }).accounts[0]!;

  it("shows the link to the radio", () => {
    expect(feed().link).toBeUndefined();
    noteLinkState(ACCT, false, NOW_MS - 5000);
    noteLinkState(ACCT, true, NOW_MS - 4000);
    noteLinkState(ACCT, true, NOW_MS - 3000);
    expect(feed().link).toEqual({ connected: true, since: new Date(NOW_MS - 4000).toISOString(), restarts: 0 });
    noteLinkState(ACCT, false, NOW_MS - 2000);
    noteLinkState(ACCT, true, NOW_MS - 1000);
    expect(feed().link).toMatchObject({ connected: true, restarts: 1 });
    resetLinkStateForTests();
  });

  it("hands out the hourly lines inside the window, oldest first", () => {
    const line = (hoursAgo: number) =>
      JSON.stringify({ ts: new Date(NOW_MS - hoursAgo * 3_600_000).toISOString(), gauges: { noiseFloorDbm: -100 - hoursAgo }, counters: { rx: 1 } });
    writeFileSync(join(dir, "history.jsonl"), [line(30), line(20), line(1), line(-5)].join("\n"));
    expect(feed().history).toEqual({ days: 0, rows: [] });
    const { history } = feed({ stationHistoryDays: 90 });
    expect(history!.days).toBe(90);
    expect(history!.rows.map((row) => row.gauges.noiseFloorDbm)).toEqual([-120, -101]);
    expect(Object.keys(history!.rows[0]!)).toEqual(["ts", "gauges"]);
  });

  it("shows warnings only while they are on, and escapes them in the report", async () => {
    const { renderDashboardHtml } = await import("./dashboard-report.js");
    const since = NOW_MS - 7_200_000;
    const brief = { text: "Noise floor -88 dBm <b>", value: -88, limit: -95, unit: "dBm" };
    writeFileSync(
      getRadioAlertStatePath(ACCT),
      JSON.stringify({
        ...emptyRadioAlertState(),
        lastTick: NOW_MS - 60_000,
        active: { noise: { since, notifiedAt: since, brief, worst: brief } },
        past: [{ key: "quiet:!0000002a", since, until: NOW_MS - 3_600_000, text: "Hilltop was quiet", value: 80, limit: 72, unit: "h" }],
        checks: { noise: "warning", reception: "low-traffic" },
      }),
    );
    const report = (over = {}) => renderDashboardHtml(buildDashboardSnapshot([{ accountId: ACCT, ...over }], { now: NOW_MS }));
    expect(feed().warnings).toMatchObject({ enabled: false, open: [], past: [] });
    expect(report()).not.toContain("Radio warnings");
    const radioAlerts = { enabled: true, watchNodes: [{ id: "!0000002a", label: "Hilltop" }] };
    const { warnings } = feed({ radioAlerts });
    expect(warnings!.open).toEqual([{ id: `noise@${new Date(since).toISOString()}`, kind: "noise", since: new Date(since).toISOString(), ...brief }]);
    expect(warnings!.past[0]).toMatchObject({ kind: "quiet", node: { id: "!0000002a", name: "Hilltop" } });
    const html = report({ radioAlerts });
    expect(html).toContain("Noise floor -88 dBm &lt;b&gt;");
    expect(html).toContain("too little traffic to judge");
    expect(html).toContain("Hilltop was quiet");
  });

  it("survives a damaged state file", () => {
    writeFileSync(getRadioAlertStatePath(ACCT), '{"version":1,"active":{"noise":{}},"ended":{},"lowBattery":{},"nodes":{},"past":[],"checks":{}}');
    expect(feed({ radioAlerts: { enabled: true } }).warnings).toMatchObject({ enabled: true, open: [] });
  });
});
