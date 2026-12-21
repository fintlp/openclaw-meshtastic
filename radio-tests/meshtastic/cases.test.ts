import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PeerAirtimeGuard } from "../core/airtime-guard.js";
import { GatewayLogTail } from "../core/log-tail.js";
import { ReplayLedger } from "../core/replay-ledger.js";
import { SafetyStop } from "../core/util.js";
import { dashboardFeed, dmPki, heardStamps, radioHealth, SILENT_CASES, keyBookAnchors, ledgerChargedSince, preflight, replayFresh, replayOld, tapbackIn, weakDm, firmwareRejectsLegacyDm, type MtContext } from "./cases.js";
import { ConfigSchema } from "./config.js";
import type { HeardPacket } from "./peer.js";

const GW = 0x0a0b0c0d;
const PEER = 0x11223344;

type Reaction = (kind: "dm" | "weak", text: string, id: number, opts: { replyId?: number; emoji?: number }) => void;

function setup(react: Reaction, over: Partial<{ anchored: boolean; hold: "hold" | "off"; firmware: string }> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "radio-mt-"));
  const logFile = join(dir, "gateway.log");
  writeFileSync(logFile, "");
  const stateDir = join(dir, "state");
  const cfg = ConfigSchema.parse({
    gateway: { nodeId: "!0a0b0c0d", host: "192.0.2.10", logFile, stateDir, firmware: over.firmware },
    peer: { transport: "tcp", host: "192.0.2.40" },
    expect: { weakDmHold: over.hold ?? "hold" },
  });
  const heard: HeardPacket[] = [];
  const gatewaySays = (text: string, pki = true): number => {
    const id = 900 + heard.length;
    heard.push({ from: GW, to: PEER, id, at: Date.now(), portnum: 1, text, payload: new TextEncoder().encode(text), replyId: 0, emoji: 0, pkiEncrypted: pki, hopStart: 3, hopLimit: 3, channel: 0 });
    return id;
  };
  const log = (line: string): void => appendFileSync(logFile, `${line}\n`);
  let nextId = 100;
  const peer = {
    myNodeNum: PEER,
    heard,
    nodes: new Map([[GW, { num: GW, publicKey: new Uint8Array(32) }]]),
    primaryChannel: { name: "", psk: Uint8Array.from([1]) },
    lora: { region: 3, modemPreset: 0 },
    airUtilTx: 1,
    channelUtil: 5,
    textsFrom: (from: number, since: number) => heard.filter((h) => h.from === from && h.at >= since && h.portnum === 1),
    airtimeMs: (n: number) => 1000 + n * 5,
    sendDm: async (_to: number, text: string, opts: { id?: number; replyId?: number; emoji?: number }) => {
      const id = opts.id ?? nextId++;
      react("dm", text, id, opts);
      return id;
    },
    sendChannelKeyDm: async (_to: number, text: string) => {
      const id = nextId++;
      react("weak", text, id, {});
      return id;
    },
  };
  const tail = new GatewayLogTail(logFile);
  tail.open();
  const ctx = {
    cfg,
    peer,
    tail,
    guard: new PeerAirtimeGuard({ perRunMs: 1e9, perHourMs: 1e9 }),
    ledger: new ReplayLedger(),
    signal: new AbortController().signal,
    log: () => undefined,
    runStartedAt: Date.now(),
    timeScale: 0.001,
    interactive: false,
    state: { answeredAt: [], keyAnchored: over.anchored ?? true },
  } as unknown as MtContext;
  return { ctx, gatewaySays, log };
}

const nonceOf = (text: string): string => /RT (\w+)/.exec(text)![1]!;

describe("meshtastic cases (fake peer, temp gateway.log)", () => {
  it("preflight refuses to run when the peer is the gateway radio", async () => {
    const { ctx } = setup(() => undefined);
    (ctx.peer as { myNodeNum: number }).myNodeNum = GW;
    await expect(preflight.run(ctx)).rejects.toThrow(SafetyStop);
  });

  it("preflight fails without the gateway's key and outside EU868", async () => {
    const a = setup(() => undefined);
    a.ctx.peer.nodes.set(GW, { num: GW });
    expect((await preflight.run(a.ctx)).status).toBe("FAIL");
    const b = setup(() => undefined);
    (b.ctx.peer as { lora: { region: number } }).lora.region = 0;
    expect((await preflight.run(b.ctx)).summary).toMatch(/EU_868/);
  });

  it("dm-pki passes on a PKI reply and fails on a channel-key reply", async () => {
    let pki = true;
    const s = setup((_k, text) => s.gatewaySays(nonceOf(text), pki));
    const ok = await dmPki.run(s.ctx);
    expect(ok.status).toBe("PASS");
    expect(s.ctx.state.dm?.replyId).toBeGreaterThan(0);
    expect(s.ctx.ledger.all()).toHaveLength(1);
    pki = false;
    const t = setup((_k, text) => t.gatewaySays(nonceOf(text), pki));
    expect((await dmPki.run(t.ctx)).status).toBe("FAIL");
  });

  it("dm-pki spots the host's pairing reply even when the first part lacks the word pairing", async () => {
    const s = setup(() => {
      s.gatewaySays("OpenClaw: access not configured.\n\nYour Meshtastic id: !b1c2d3e4");
      s.gatewaySays("Pairing code:\n```\nK7Q2ZP\n```\n\nAsk the bot owner to approve with:\n```\nopenclaw pairing approve meshtastic K7Q2ZP\n```");
    });
    const r = await dmPki.run(s.ctx);
    expect(r.status).toBe("INCONCLUSIVE");
    expect(r.summary).toContain("openclaw pairing approve meshtastic K7Q2ZP");
  });

  it("dm-pki reports an unpaired peer with the approve command instead of passing", async () => {
    const s = setup(() => s.gatewaySays("OpenClaw: access not configured. Pairing code: K7Q2ZP. Ask the bot owner to approve with: openclaw pairing approve meshtastic K7Q2ZP"));
    const r = await dmPki.run(s.ctx);
    expect(r.status).toBe("INCONCLUSIVE");
    expect(r.summary).toContain("openclaw pairing approve meshtastic K7Q2ZP");
    expect(s.ctx.ledger.all()).toHaveLength(0);
  });

  it("tapback passes only with the reaction line and no reply", async () => {
    const s = setup((_k, _t, _id, opts) => s.log(`[default] meshtastic: reaction from !11223344 on packet ${opts.replyId} queued for the session (no agent turn)`));
    s.ctx.state.dm = { id: 1, text: "x", sentAt: Date.now(), replyId: 777 };
    expect((await tapbackIn.run(s.ctx)).status).toBe("PASS");
    const t = setup(() => t.gatewaySays("thanks!"));
    t.ctx.state.dm = { id: 1, text: "x", sentAt: Date.now(), replyId: 777 };
    expect((await tapbackIn.run(t.ctx)).status).toBe("FAIL");
  });

  it("tapback fails when the host ran an agent turn for it, even without a reply", async () => {
    const s = setup((_k, _t, id) => s.log(`[turn/execution] visible channel turn dispatched with no queued reply payloads: channel=meshtastic messageId=${id} sessionKey=agent:main:meshtastic:direct:x`));
    s.ctx.state.dm = { id: 1, text: "x", sentAt: Date.now(), replyId: 777 };
    const r = await tapbackIn.run(s.ctx);
    expect(r.status).toBe("FAIL");
    expect(r.summary).toContain("agent turn");
  });

  it("weak DM from an anchored peer: gate drop passes, an answer fails", async () => {
    const s = setup(() => s.log("[default] meshtastic: identity gate drop DM !11223344 (reason=known-key-unverified grade=psk-grade fp=ab12)"));
    expect((await weakDm.run(s.ctx)).status).toBe("PASS");
    const t = setup((_k, text) => t.gatewaySays(nonceOf(text)));
    expect((await weakDm.run(t.ctx)).status).toBe("FAIL");
    const u = setup(() => u.log("meshtastic: held weak-encryption DM from !11223344 (grade=psk-grade code=K7Q2ZP owner notice=session)"));
    expect((await weakDm.run(u.ctx)).status).toBe("FAIL");
  });

  it("weak DM with no trace: pass only when the gateway firmware rejects legacy DMs itself", async () => {
    expect(firmwareRejectsLegacyDm("2.7.15.567b8ea")).toBe(true);
    expect(firmwareRejectsLegacyDm("2.8.0")).toBe(true);
    expect(firmwareRejectsLegacyDm("2.7.14")).toBe(false);
    expect(firmwareRejectsLegacyDm(undefined)).toBe(false);
    const s = setup(() => undefined, { firmware: "2.7.26" });
    const r = await weakDm.run(s.ctx);
    expect(r.status).toBe("PASS");
    expect(r.summary).toContain("firmware 2.7.26");
    const t = setup(() => undefined, { firmware: "2.7.14" });
    expect((await weakDm.run(t.ctx)).status).toBe("INCONCLUSIVE");
    const u = setup((_k, text) => u.gatewaySays(nonceOf(text)), { firmware: "2.7.26" });
    expect((await weakDm.run(u.ctx)).status).toBe("FAIL");
  });

  it("weak DM from an unanchored peer with hold on: held passes and names the code", async () => {
    const s = setup(() => s.log("meshtastic: held weak-encryption DM from !11223344 (grade=psk-grade code=K7Q2ZP owner notice=session)"), { anchored: false });
    const r = await weakDm.run(s.ctx);
    expect(r.status).toBe("PASS");
    expect(r.summary).toContain("/meshtastic_deny K7Q2ZP");
  });

  it("replay-fresh fails when the gateway answers a re-sent packet id", async () => {
    const s = setup((_k, _t, id) => s.log(`meshtastic: drop duplicate inbound (sender !11223344 packet ${id})`));
    s.ctx.state.dm = { id: 4242, text: "RT ABCDEF: x", sentAt: Date.now() - 3600_000, replyId: 1 };
    expect((await replayFresh.run(s.ctx)).status).toBe("PASS");
    const t = setup(() => t.gatewaySays("ABCDEF"));
    t.ctx.state.dm = { id: 4242, text: "RT ABCDEF: x", sentAt: Date.now() - 3600_000, replyId: 1 };
    expect((await replayFresh.run(t.ctx)).status).toBe("FAIL");
  });

  it("replay-24h replays an old ledger entry with its original id and expects the replay line", async () => {
    const sent: number[] = [];
    const s = setup((_k, _t, id) => {
      sent.push(id);
      s.log(`meshtastic: drop DM replay (sender !11223344 packet ${id} was first admitted 25.0 h ago; the DM replay history keeps 30 days)`);
    });
    expect((await replayOld.run(s.ctx)).status).toBe("SKIP");
    s.ctx.ledger.add({ peer: "!11223344", gateway: "!0a0b0c0d", sentAt: Date.now() - 25 * 3600_000, text: "RT OLDOLD: x", frameId: 5151 });
    const r = await replayOld.run(s.ctx);
    expect(r.status).toBe("PASS");
    expect(sent).toEqual([5151]);
    expect(s.ctx.ledger.all()[0]!.replayedAt).toBeDefined();
  });
});

describe("read-only state helpers", () => {
  it("reads key book anchors (pins and tombstones)", () => {
    expect(keyBookAnchors({ pins: [{ num: 1 }], evicted: [{ num: 2 }] }, 2)).toBe(true);
    expect(keyBookAnchors({ pins: [{ num: 1 }] }, 3)).toBe(false);
    expect(keyBookAnchors(undefined, 3)).toBeUndefined();
  });

  it("sums airtime ledger charges since a time", () => {
    expect(ledgerChargedSince({ charges: [[10, 100], [20, 50.5], [5, 999]] }, 10)).toBe(150.5);
    expect(ledgerChargedSince({}, 0)).toBeUndefined();
  });
});

describe("checks on the dashboard feed", () => {
  const nowS = (): number => Date.now() / 1000;
  const account = (over = {}) => ({
    accountId: "default", selfId: "!0a0b0c0d", stations: { total: 5, heard1h: 1, heard24h: 1 }, nodes: [{ id: "!11223344", lastHeard: nowS() }],
    own: { name: "Home Gateway", localStats: { numPacketsRx: 100, numPacketsRxBad: 2, at: nowS() - 600 } }, ...over,
  });
  const withFeed = (a: object, stderr = ""): MtContext => {
    const { ctx } = setup(() => { throw new Error("these checks must not transmit"); });
    ctx.readFeed = async () => ({ account: a as never, stderr });
    return ctx;
  };

  it("pass on a healthy gateway and transmit nothing", async () => {
    for (const c of SILENT_CASES) expect((await c.run(withFeed(account()))).status, c.id).toBe("PASS");
  });

  it("radio-health warns about damaged packets", async () => {
    const own = { localStats: { numPacketsRx: 100, numPacketsRxBad: 60, at: nowS() } };
    expect((await radioHealth.run(withFeed(account({ own })))).siteWarning).toContain("60 % of 100 packets");
  });

  it("heard-stamps fails when a reconnect made saved stations look heard", async () => {
    const at = nowS() - 300;
    const nodes = Array.from({ length: 6 }, (_, i) => ({ id: String(i), lastHeard: at + i / 2 }));
    expect((await heardStamps.run(withFeed(account({ nodes })))).status).toBe("FAIL");
  });

  it("dashboard-feed waits for the test node to show as just heard", async () => {
    const ctx = withFeed(account());
    ctx.state.dm = { id: 1, text: "x", sentAt: Date.now(), replyId: 2 };
    let calls = 0;
    ctx.readFeed = async () => ({ account: account({ nodes: ++calls < 3 ? [] : [{ id: "!11223344", lastHeard: nowS() }] }) as never, stderr: "" });
    expect((await dashboardFeed.run(ctx)).status).toBe("PASS");
    expect(calls).toBe(3);
    ctx.readFeed = async () => ({ account: account({ nodes: [{ id: "!11223344", lastHeard: nowS() - 7200 }] }) as never, stderr: "" });
    expect((await dashboardFeed.run(ctx)).summary).toContain("does not show it as just heard");
  });

  it("dashboard-feed fails on private data, a plugin error or the wrong node", async () => {
    expect((await dashboardFeed.run(withFeed(account({ nodes: [{ id: "a", lat: 51.5 }] })))).summary).toContain("do not belong");
    expect((await dashboardFeed.run(withFeed(account(), "PluginDashboardDeclarationError: x"))).status).toBe("FAIL");
    expect((await dashboardFeed.run(withFeed(account({ selfId: "!00000001" })))).status).toBe("FAIL");
  });
});
