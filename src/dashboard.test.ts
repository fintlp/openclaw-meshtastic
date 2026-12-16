import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { handleDashboardRequest } from "./dashboard-method.js";
import { buildDashboardSnapshot, DASHBOARD_MAX_HOURS, resolveDashboardHours } from "./dashboard.js";
import { resetGroupLogStateForTests, setGroupLogPathForTests } from "./group-log.js";
import { recordNodeInfo, resetNodeBookForTests, setNodeBookPathForTests, setNodeBookSelf } from "./node-book.js";

const ACCT = "default";
const NOW_MS = Date.parse("2026-01-10T12:30:00Z");
const NOW_S = Math.floor(NOW_MS / 1000);
let dir: string;

beforeEach(() => {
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
    expect(html).not.toMatch(/<script|<img|https?:\/\/(?!www\.w3\.org)/i);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain("51.47");
    expect(Buffer.byteLength(html)).toBeLessThan(60_000);
  });

  it("writes one 0600 file per account selection and replaces it", async () => {
    const { setReportDirForTests } = await import("./dashboard-report.js");
    const { handleReportRequest } = await import("./dashboard-method.js");
    const { readdirSync, statSync } = await import("node:fs");
    setReportDirForTests(join(dir, "reports"));
    try {
      const cfg = () => ({ channels: { meshtastic: { enabled: true, host: "192.0.2.10" } } }) as never;
      const results: Array<{ ok: boolean; payload?: { path: string; bytes: number } }> = [];
      handleReportRequest({}, (ok, payload) => results.push({ ok, payload: payload as never }), cfg, NOW_MS);
      handleReportRequest({ accountId: "../evil" }, (ok, payload) => results.push({ ok, payload: payload as never }), cfg, NOW_MS);
      handleReportRequest({}, (ok, payload) => results.push({ ok, payload: payload as never }), cfg, NOW_MS);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(readdirSync(join(dir, "reports")).sort()).toEqual(["meshtastic-report.___evil.html", "meshtastic-report.html"]);
      expect(statSync(results[0]!.payload!.path).mode & 0o777).toBe(0o600);
    } finally {
      setReportDirForTests(undefined);
    }
  });
});
