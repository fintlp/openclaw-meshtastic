import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "bundled-skills", "meshtastic-operate", "station-map.py");
const hasPython = spawnSync("python3", ["--version"]).status === 0;
const NOW = Math.floor(Date.now() / 1000);

function node(id: string, name: string, lat: number | undefined, lon: number | undefined, extra: Record<string, unknown> = {}) {
  return { id, name, shortName: id.slice(1, 5), self: false, lat, lon, lastHeard: NOW - 600, hopsAway: 1, viaMqtt: false, role: "client", ...extra };
}

describe.skipIf(!hasPython)("station-map.py", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mt-map-"));
    const nodes = [
      node("!gw", "Gateway", 51.5, -0.12, { self: true, hopsAway: 0 }),
      node("!a1", "<script>alert(1)</script>", 51.51, -0.11, { hopsAway: 0 }),
      node("!a2", "Near", 51.49, -0.1, { precisionBits: 13 }),
      node("!a3", "Old", 51.52, -0.14, { lastHeard: NOW - 10 * 86400 }),
      node("!a4", "Far away", 52.9, -0.12),
      node("!a5", "No position", undefined, undefined),
      node("!a6", "Null island", 0, 0),
    ];
    writeFileSync(join(dir, "meshtastic-nodes.json"), JSON.stringify({ version: 1, accountId: "default", selfId: "!gw", nodes }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (...args: string[]) =>
    spawnSync("python3", [SCRIPT, "--state", dir, "--out", join(dir, "map.html"), ...args], { encoding: "utf8" });

  it("draws an offline, escaped map with the credit footer", () => {
    const r = run("--range", "4");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/4 of 6 stations mapped/);
    const html = readFileSync(join(dir, "map.html"), "utf8");
    expect(statSync(join(dir, "map.html")).mode & 0o777).toBe(0o600);
    expect(html).not.toMatch(/<script|<img|<link|https?:\/\/(?!www\.w3\.org|github\.com\/fintlp\/openclaw-meshtastic")/i);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("1 station(s) beyond 4.0 km");
    expect(html).toContain('<td class="num">1</td><td>client</td>');
    expect(html).toMatch(/<footer>Generated with <a href="https:\/\/github\.com\/fintlp\/openclaw-meshtastic">openclaw-meshtastic v[\d.]+<\/a> for OpenClaw by fintlp<\/footer>/);
  });

  it("leaves the footer out with --no-footer", () => {
    expect(run("--no-footer").status).toBe(0);
    expect(readFileSync(join(dir, "map.html"), "utf8")).not.toContain("<footer");
  });

  it("measures across the 180th meridian and keeps a station with a clock ahead", () => {
    const nodes = [
      node("!gw", "Gateway", 10, 179.99, { self: true }),
      node("!b1", "Across", 10, -179.99, { lastHeard: NOW + 86400 }),
    ];
    writeFileSync(join(dir, "meshtastic-nodes.json"), JSON.stringify({ nodes }));
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/1 of 1 stations mapped, 0 heard in 24 h, 0 direct, farthest 2\.2 km/);
  });

  it("reads a named account's file under the plugin's account id", () => {
    writeFileSync(join(dir, "meshtastic-nodes.ops-team.json"), JSON.stringify({ nodes: [node("!c1", "Ops station", 51.5, -0.12)] }));
    const r = run("--account", "Ops Team");
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, "map.html"), "utf8")).toContain("Ops station");
    expect(run("--account", "../../etc/x").stderr).toContain("meshtastic-nodes.etc-x.json");
  });

  it("rejects bad arguments and hostile files with a message, not a traceback", () => {
    for (const args of [["--range", "nan"], ["--range", "inf"], ["--rows", "-1"], ["--stale-days", "-3"]]) {
      const r = run(...args);
      expect(r.status).not.toBe(0);
      expect(r.stderr).not.toContain("Traceback");
    }
    writeFileSync(join(dir, "meshtastic-nodes.json"), "[".repeat(100_000) + "]".repeat(100_000));
    // Python builds differ: one refuses this nesting depth, another parses it. Both must end cleanly.
    const deep = run();
    expect(deep.signal).toBeNull();
    expect(deep.stderr).not.toContain("Traceback");
    if (deep.status !== 0) expect(deep.stderr).toContain("cannot read the station list");
    writeFileSync(join(dir, "meshtastic-nodes.json"), `{"nodes":[{"name":"Big","lat":1${"0".repeat(400)},"lon":1,"lastHeard":"x","hopsAway":{}}, 7, null]}`);
    expect(run().status).toBe(0);
    const out = spawnSync("python3", [SCRIPT, "--state", dir, "--out", join(dir, "missing", "map.html")], { encoding: "utf8" });
    expect(out.stderr).toContain("cannot write the map");
    expect(out.stderr).not.toContain("Traceback");
  });

  describe("centre", () => {
    const noSelf = () =>
      writeFileSync(join(dir, "meshtastic-nodes.json"), JSON.stringify({ nodes: [
        node("!gw", "Gateway", undefined, undefined, { self: true }),
        node("!d1", "North", 51.51, -0.12),
        node("!d2", "South", 51.49, -0.12),
        node("!d3", "Middle", 51.5, -0.12),
      ] }));
    const centreFile = () => join(dir, "meshtastic-map-centre.json");

    it("uses the gateway's own position first, even with a saved centre", () => {
      expect(run("--set-center", "51.6,-0.12").status).toBe(0);
      const r = run();
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("centred on this gateway");
      expect(r.stdout).not.toContain("No centre known");
    });

    it("falls back to the median station and asks for a centre", () => {
      noSelf();
      const r = run();
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("centred on the median station");
      expect(r.stdout).toContain("--set-center LAT,LON");
    });

    it("saves a private centre and uses it when the gateway has no position", () => {
      noSelf();
      const s = run("--set-center", "51.5, -0.12");
      expect(s.status).toBe(0);
      expect(statSync(centreFile()).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(centreFile(), "utf8"))).toEqual({ lat: 51.5, lon: -0.12 });
      const r = run();
      expect(r.stdout).toContain("centred on the saved position");
      expect(r.stdout).toMatch(/farthest 1\.1 km/);
      expect(r.stdout).not.toContain("No centre known");
      expect(readFileSync(join(dir, "map.html"), "utf8")).toContain("centred on the saved position");
    });

    it("--center wins for one map and is not saved", () => {
      const r = run("--center", "51.4,-0.12");
      expect(r.stdout).toContain("centred on the given position");
      expect(r.stdout).toMatch(/farthest 166 km/);
      expect(readdirSync(dir)).not.toContain("meshtastic-map-centre.json");
    });

    it("--clear-center deletes the saved centre", () => {
      noSelf();
      run("--set-center", "51.5,-0.12");
      expect(run("--clear-center").stdout).toContain("Saved centre deleted.");
      expect(readdirSync(dir)).not.toContain("meshtastic-map-centre.json");
      expect(run().stdout).toContain("median station");
    });

    it("rejects bad positions and ignores a broken saved file", () => {
      for (const v of ["abc", "91,0", "0,0", "1,2,3", "nan,1", "inf,inf", "51.5"]) {
        for (const opt of ["--center", "--set-center"]) {
          const r = run(opt, v);
          expect(r.status).not.toBe(0);
          expect(r.stderr).toContain("LAT,LON");
          expect(r.stderr).not.toContain("Traceback");
        }
      }
      noSelf();
      for (const junk of ["{", "[]", '{"lat":true,"lon":1}', '{"lat":"51","lon":"0"}', '{"lat":1e999,"lon":0}']) {
        writeFileSync(centreFile(), junk);
        const r = run();
        expect(r.status).toBe(0);
        expect(r.stdout).toContain("median station");
      }
    });
  });

  it("fails cleanly without a node book", () => {
    rmSync(join(dir, "meshtastic-nodes.json"));
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("cannot read the station list");
  });
});

describe("bundled skills", () => {
  it("ship source only, no compiled bytecode", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "bundled-skills");
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name, ...walk(join(d, e.name))] : [e.name]));
    expect(walk(root).filter((n) => n === "__pycache__" || n.endsWith(".pyc"))).toEqual([]);
  });
});
