/**
 * On-air checks for openclaw-meshtastic. Each case sends at most a few short
 * DMs from the test peer to the gateway radio and reads the answer on air
 * (the peer's radio) and in gateway.log (read-only).
 *
 * What each case covers is listed in `covers`. The gateway's reply wording
 * comes from the agent, so cases that need agent text only check that a
 * reply arrived and carries the nonce; protocol properties (PKI, chunk sizes,
 * no reply to a replay) are checked strictly.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PeerAirtimeGuard } from "../core/airtime-guard.js";
import type { GatewayLogTail, LogMark } from "../core/log-tail.js";
import { GATEWAY_TROUBLE_PATTERNS } from "../core/log-tail.js";
import { readGatewayPid } from "../core/gateway-health.js";
import { finite, heardStampOutcome, pluginErrors, privateFields, radioHealthOutcome, type FeedReader } from "../core/feed.js";
import { openclawMessageSend } from "../core/gateway-cli.js";
import type { ReplayLedger } from "../core/replay-ledger.js";
import type { Outcome, TestCase } from "../core/runner.js";
import { SafetyStop, escapeRegExp, isValidUtf8, makeNonce, sleep } from "../core/util.js";
import type { HarnessConfig } from "./config.js";
import type { HeardPacket, MeshtasticPeer } from "./peer.js";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const EU_868 = 3;

export type MtContext = {
  cfg: HarnessConfig;
  peer: MeshtasticPeer;
  tail: GatewayLogTail;
  guard: PeerAirtimeGuard;
  ledger: ReplayLedger;
  signal: AbortSignal;
  log: (line: string) => void;
  runStartedAt: number;
  gatewayPid?: number;
  /** The plugin's dashboard feed, through the OpenClaw CLI. */
  readFeed: FeedReader;
  /** Multiplier for every wait (1 on air; tiny in unit tests). */
  timeScale: number;
  /** --with interactive: wait for the owner to approve a held DM. */
  interactive: boolean;
  state: {
    /** First DM of this run that the agent answered. */
    dm?: { id: number; text: string; sentAt: number; replyId: number };
    /** Send times of DMs the gateway answered in this run (turn budget). */
    answeredAt: number[];
    keyAnchored?: boolean;
  };
};

export function nodeIdOf(num: number): string {
  return `!${(num >>> 0).toString(16).padStart(8, "0")}`;
}

/** A wait in ms, scaled for unit tests. */
function ms(ctx: MtContext, n: number): number {
  return n * ctx.timeScale;
}

function gw(ctx: MtContext): number {
  return ctx.cfg.gateway.nodeId;
}

function peerId(ctx: MtContext): string {
  return nodeIdOf(ctx.peer.myNodeNum ?? 0);
}

function idPattern(id: string): string {
  return escapeRegExp(id);
}

/** Wait until the gateway sends us a text DM matching `match` (or any, when omitted). */
async function waitForReply(ctx: MtContext, since: number, timeoutMs: number, match?: (h: HeardPacket) => boolean): Promise<HeardPacket | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !ctx.signal.aborted) {
    const hit = ctx.peer.textsFrom(gw(ctx), since).find((h) => (match ? match(h) : true));
    if (hit) return hit;
    await sleep(500, ctx.signal);
  }
  return undefined;
}

/** Collect a multi-part reply: everything from the gateway until `quietMs` of silence. */
async function collectParts(ctx: MtContext, since: number, firstTimeoutMs: number, quietMs: number, maxMs: number): Promise<HeardPacket[]> {
  const first = await waitForReply(ctx, since, firstTimeoutMs);
  if (!first) return [];
  const hardStop = Date.now() + maxMs;
  let last = Date.now();
  let count = 1;
  while (Date.now() < hardStop && Date.now() - last < quietMs && !ctx.signal.aborted) {
    await sleep(1_000, ctx.signal);
    const now = ctx.peer.textsFrom(gw(ctx), since).length;
    if (now !== count) {
      count = now;
      last = Date.now();
    }
  }
  return ctx.peer.textsFrom(gw(ctx), since);
}

/** Texts the gateway sent us after `since` (to prove silence). */
function gatewayTexts(ctx: MtContext, since: number): HeardPacket[] {
  return ctx.peer.textsFrom(gw(ctx), since);
}

/**
 * The host's pairing reply starts "OpenClaw: access not configured." and is
 * split at textChunkLimit, so the first part may not contain the word "pairing".
 */
const PAIRING_CHALLENGE = /pairing|access not configured/i;

/**
 * A pairing challenge instead of an agent reply means the peer is not paired
 * yet. Collect the parts for a few seconds and pull out the approve code.
 */
async function pairingNotice(ctx: MtContext, first: HeardPacket, since: number): Promise<Outcome | undefined> {
  if (!PAIRING_CHALLENGE.test(first.text ?? "")) return undefined;
  await sleep(ms(ctx, 20_000), ctx.signal);
  const all = ctx.peer.textsFrom(gw(ctx), since).map((h) => h.text ?? "").join(" ");
  const code = /pairing approve meshtastic (\S+)/i.exec(all)?.[1] ?? /code:?\s*([A-Z0-9]{4,12})/i.exec(all)?.[1];
  return {
    status: "INCONCLUSIVE",
    summary: `the peer is not paired yet: run \`openclaw pairing approve meshtastic ${code ?? "CODE"}\`, then run again`,
  };
}

function containsNonce(h: HeardPacket, nonce: string): boolean {
  return (h.text ?? "").toUpperCase().includes(nonce);
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function stateFile(ctx: MtContext, base: string): string {
  const acct = ctx.cfg.gateway.accountId;
  return join(ctx.cfg.gateway.stateDir, acct && acct !== "default" ? `${base}.${acct}.json` : `${base}.json`);
}

/** Does the gateway's key book anchor the peer (pin or eviction tombstone)? Read-only. */
export function keyBookAnchors(doc: unknown, num: number): boolean | undefined {
  if (!doc || typeof doc !== "object") return undefined;
  const d = doc as { pins?: Array<{ num?: number }>; evicted?: Array<{ num?: number }> };
  const has = (list?: Array<{ num?: number }>): boolean => Array.isArray(list) && list.some((e) => e && e.num === num);
  return has(d.pins) || has(d.evicted);
}

/** Sum of the gateway airtime ledger charges at or after `since` (ms on air). Read-only. */
export function ledgerChargedSince(doc: unknown, since: number): number | undefined {
  if (!doc || typeof doc !== "object") return undefined;
  const charges = (doc as { charges?: unknown }).charges;
  if (!Array.isArray(charges)) return undefined;
  let sum = 0;
  for (const c of charges) {
    if (Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number" && c[0] >= since) sum += c[1];
  }
  return sum;
}

function agentPrompt(nonce: string, ask: string): string {
  return `RT ${nonce}: radio test from the owner's test node. ${ask}`;
}

async function sendAgentDm(ctx: MtContext, text: string, what: string, opts: { id?: number } = {}): Promise<{ id: number; sentAt: number; mark: LogMark }> {
  const mark = ctx.tail.mark();
  const sentAt = Date.now();
  const id = await ctx.peer.sendDm(gw(ctx), text, { what, id: opts.id });
  return { id, sentAt, mark };
}

function silenceOutcome(ctx: MtContext, since: number, label: string): Outcome | undefined {
  const leaked = gatewayTexts(ctx, since);
  if (leaked.length > 0) {
    return {
      status: "FAIL",
      summary: `${label}: the gateway answered (${leaked.length} DM part(s)) but must not`,
      evidence: leaked.slice(0, 3).map((h) => `reply packet ${h.id}: ${JSON.stringify((h.text ?? "").slice(0, 60))}`),
    };
  }
  return undefined;
}

export const preflight: TestCase<MtContext> = {
  id: "preflight",
  title: "Safety and readiness checks (no transmission)",
  covers: [],
  async run(ctx) {
    const p = ctx.peer;
    const evidence: string[] = [];
    if (p.myNodeNum === gw(ctx)) {
      throw new SafetyStop(`the peer radio is the gateway radio (${nodeIdOf(gw(ctx))}); disconnecting`);
    }
    evidence.push(`peer ${peerId(ctx)} firmware ${p.firmwareVersion ?? "unknown"}, region ${p.lora?.region ?? "?"}, preset ${p.lora?.modemPreset ?? "?"}, hopLimit for tests ${ctx.cfg.peer.hopLimit}`);
    if (p.isLicensed) return { status: "FAIL", summary: "peer radio is in licensed (ham) mode; turn it off on the test peer", evidence };
    if (p.lora?.region !== EU_868) {
      return { status: "FAIL", summary: `peer region is ${p.lora?.region ?? "unset"}, expected EU_868 (3); the airtime limits assume EU868`, evidence };
    }
    if (p.lora?.txEnabled === false) return { status: "FAIL", summary: "peer radio has TX disabled", evidence };
    const gwNode = p.nodes.get(gw(ctx));
    if (!gwNode) {
      return { status: "FAIL", summary: `the peer has not heard the gateway radio ${nodeIdOf(gw(ctx))} yet (not in its node list)`, evidence };
    }
    if (!gwNode.publicKey || gwNode.publicKey.length !== 32) {
      return { status: "FAIL", summary: "the peer has no public key for the gateway radio, so its DMs would not be PKI; wait for a NodeInfo exchange", evidence };
    }
    evidence.push(`gateway ${nodeIdOf(gw(ctx))} (${gwNode.longName ?? "no name"}) known to the peer with a public key`);
    if (!p.primaryChannel) return { status: "FAIL", summary: "peer did not report its primary channel", evidence };
    if (p.airUtilTx !== undefined && p.airUtilTx > ctx.cfg.limits.maxPeerAirUtilTxPercent) {
      return { status: "FAIL", summary: `peer airUtilTx ${p.airUtilTx.toFixed(1)} % is above ${ctx.cfg.limits.maxPeerAirUtilTxPercent} %`, evidence };
    }
    if (p.channelUtil !== undefined && p.channelUtil > ctx.cfg.limits.maxChannelUtilPercent) {
      return { status: "FAIL", summary: `channel utilisation ${p.channelUtil.toFixed(1)} % is above ${ctx.cfg.limits.maxChannelUtilPercent} %; try later`, evidence };
    }
    evidence.push(`peer airUtilTx ${p.airUtilTx?.toFixed(2) ?? "n/a"} %, channel ${p.channelUtil?.toFixed(1) ?? "n/a"} %`);
    const kb = readJson(stateFile(ctx, "meshtastic-keys"));
    ctx.state.keyAnchored = keyBookAnchors(kb, p.myNodeNum!);
    evidence.push(`gateway key book ${kb === undefined ? "not readable" : ctx.state.keyAnchored ? "anchors the peer" : "does not anchor the peer"}`);
    evidence.push(`gateway ${ctx.gatewayPid ? `pid ${ctx.gatewayPid}` : "pid unknown"}; log ${ctx.tail.path}`);
    return { status: "PASS", summary: "peer is a separate node, EU868, knows the gateway's key; channel quiet enough", evidence };
  },
};

export const radioHealth: TestCase<MtContext> = {
  id: "radio-health",
  title: "Reception at the gateway radio is good enough for a fair test (no transmission)",
  covers: ["site"],
  async run(ctx) {
    const feed = await ctx.readFeed();
    if ("problem" in feed) return { status: "FAIL", summary: feed.problem, evidence: feed.evidence };
    const stats = (feed.account.own?.localStats ?? {}) as Record<string, unknown>;
    const at = finite(stats.at);
    return radioHealthOutcome({
      noiseFloorDbm: finite(stats.noiseFloor),
      received: finite(stats.numPacketsRx), // good and damaged
      damaged: finite(stats.numPacketsRxBad),
      ageMin: at === undefined ? undefined : Date.now() / 60_000 - at / 60,
    }, ctx.cfg.expect);
  },
};

export const heardStamps: TestCase<MtContext> = {
  id: "heard-stamps",
  title: "Saved stations do not look freshly heard after a gateway restart (no transmission)",
  covers: ["restart"],
  async run(ctx) {
    // A LongFast channel carries a few packets in 5 seconds at most, from fewer stations.
    return heardStampOutcome(await ctx.readFeed(), { suspicious: 6 });
  },
};

export const dashboardFeed: TestCase<MtContext> = {
  id: "dashboard-feed",
  title: "Dashboard feed answers, shows the test node as just heard and holds nothing private (no transmission)",
  covers: ["dashboard"],
  async run(ctx) {
    const sentAt = ctx.state.dm?.sentAt;
    // The plugin writes its node book with a delay, so give the DM up to 90 s to show.
    const deadline = Date.now() + ms(ctx, 90_000);
    for (;;) {
      const feed = await ctx.readFeed();
      if ("problem" in feed) return { status: "FAIL", summary: feed.problem, evidence: feed.evidence };
      const errors = pluginErrors(feed.stderr);
      if (errors.length) return { status: "FAIL", summary: "a plugin reports an error while loading", evidence: errors };
      const leaks = privateFields(feed.account);
      if (leaks.length) return { status: "FAIL", summary: `${leaks.length} field(s) that do not belong in the feed`, evidence: leaks.slice(0, 5) };
      const { selfId, stations, nodes } = feed.account;
      if (selfId !== nodeIdOf(gw(ctx))) return { status: "FAIL", summary: `the feed names ${selfId ?? "no"} own node, expected the gateway radio` };
      const evidence = [`${stations?.total ?? 0} station(s) known, ${stations?.heard24h ?? 0} heard in 24 h`];
      const fine = "the feed answers, names the right node and holds no positions, keys or texts";
      if (sentAt === undefined) return { status: "PASS", summary: `${fine} (no DM in this run to look for)`, evidence };
      const row = nodes?.find((n) => n.id === peerId(ctx));
      // One minute of slack: the radio's clock sets the time, not the gateway's.
      if (row && (row.lastHeard ?? 0) >= sentAt / 1000 - 60) return { status: "PASS", summary: `${fine}; the test node shows as just heard`, evidence };
      if (Date.now() >= deadline || ctx.signal.aborted) {
        evidence.push(row ? `test node last heard ${new Date((row.lastHeard ?? 0) * 1000).toISOString()}, DM sent ${new Date(sentAt).toISOString()}` : "the test node is not in the list");
        return { status: "FAIL", summary: "the gateway answered the test node, but the feed does not show it as just heard", evidence };
      }
      await sleep(ms(ctx, 15_000), ctx.signal);
    }
  },
};

export const dmPki: TestCase<MtContext> = {
  id: "dm-pki",
  title: "DM round trip, PKI both ways",
  covers: ["#94", "#104"],
  async run(ctx) {
    const nonce = makeNonce();
    const text = agentPrompt(nonce, `Reply with only this code: ${nonce}`);
    const { id, sentAt, mark } = await sendAgentDm(ctx, text, "dm-pki");
    const reply = await waitForReply(ctx, sentAt, ms(ctx, ctx.cfg.limits.replyTimeoutSec * 1000));
    const drop = ctx.tail.find(mark, new RegExp(`identity gate drop DM ${idPattern(peerId(ctx))}`, "i"));
    if (drop) return { status: "FAIL", summary: "the gateway dropped a PKI DM at the identity gate", evidence: [drop] };
    if (!reply) {
      return { status: "INCONCLUSIVE", summary: `no reply within ${ctx.cfg.limits.replyTimeoutSec} s (frame lost, agent slow, or pairing missing)`, evidence: ctx.tail.since(mark).filter((l) => /meshtastic/i.test(l)).slice(-5) };
    }
    const unpaired = await pairingNotice(ctx, reply, sentAt);
    if (unpaired) return unpaired;
    ctx.state.answeredAt.push(sentAt);
    ctx.state.dm = { id, text, sentAt, replyId: reply.id };
    ctx.ledger.add({ peer: peerId(ctx), gateway: nodeIdOf(gw(ctx)), sentAt, text, frameId: id });
    const evidence = [`sent packet ${id}; reply packet ${reply.id} after ${((reply.at - sentAt) / 1000).toFixed(0)} s, pkiEncrypted=${reply.pkiEncrypted}`];
    if (!reply.pkiEncrypted) return { status: "FAIL", summary: "the gateway's reply was not PKI-encrypted (outbound DMs must request PKI)", evidence };
    if (!containsNonce(reply, nonce)) return { status: "PASS", summary: "PKI reply arrived; the agent did not repeat the code (wording only)", evidence };
    return { status: "PASS", summary: "PKI DM in, PKI reply out, nonce echoed", evidence };
  },
};

export const tapbackIn: TestCase<MtContext> = {
  id: "tapback-in",
  title: "Inbound tapback becomes a note, not a turn",
  covers: ["#96"],
  async run(ctx) {
    const dm = ctx.state.dm;
    if (!dm) return { status: "SKIP", summary: "needs a reply packet from dm-pki" };
    const mark = ctx.tail.mark();
    const sentAt = Date.now();
    const tapId = await ctx.peer.sendDm(gw(ctx), "👍", { replyId: dm.replyId, emoji: 1, what: "tapback" });
    const line = await ctx.tail.waitFor(mark, new RegExp(`reaction from ${idPattern(peerId(ctx))} on packet ${dm.replyId} queued`, "i"), ms(ctx, 45_000), ctx.signal);
    await sleep(Math.max(0, ms(ctx, 60_000) - (Date.now() - sentAt)), ctx.signal);
    const leaked = silenceOutcome(ctx, sentAt, "tapback");
    if (leaked) return leaked;
    // Without tapback handling the host runs a normal agent turn; when the agent stays silent nothing goes on air,
    // but the host logs the turn with the packet id as messageId. That turn is the failure this case exists to catch.
    const turn = ctx.tail.find(mark, new RegExp(`turn dispatched.*channel=meshtastic messageId=${tapId}\\b`, "i"));
    if (turn) return { status: "FAIL", summary: "the tapback started an agent turn (the agent sent no reply)", evidence: [turn.slice(0, 200)] };
    if (!line) return { status: "INCONCLUSIVE", summary: "no reaction line, no agent turn and no reply (frame not received?)" };
    return { status: "PASS", summary: "reaction queued for the session, no agent turn, no reply on air", evidence: [line] };
  },
};

export const chunking: TestCase<MtContext> = {
  id: "chunking",
  title: "Long reply: byte-accurate chunks, valid UTF-8, all PKI",
  covers: ["chunking", "#104"],
  async run(ctx) {
    const nonce = makeNonce();
    const text = agentPrompt(nonce, `Reply with the NATO alphabet Alfa to Zulu, one word per line, each line starting with ${nonce}, then the same list in reverse.`);
    const { sentAt } = await sendAgentDm(ctx, text, "chunking");
    const parts = await collectParts(ctx, sentAt, ms(ctx, ctx.cfg.limits.replyTimeoutSec * 1000), ms(ctx, 60_000), ms(ctx, 600_000));
    if (parts.length === 0) return { status: "INCONCLUSIVE", summary: "no reply" };
    ctx.state.answeredAt.push(sentAt);
    const limit = ctx.cfg.expect.textChunkLimit;
    const evidence = parts.map((h) => `part packet ${h.id}: ${h.payload.length} B, pki=${h.pkiEncrypted}, starts ${JSON.stringify((h.text ?? "").slice(0, 12))}`);
    const tooBig = parts.filter((h) => h.payload.length > limit);
    if (tooBig.length) return { status: "FAIL", summary: `${tooBig.length} part(s) over textChunkLimit ${limit} B`, evidence };
    const broken = parts.filter((h) => !isValidUtf8(h.payload));
    if (broken.length) return { status: "FAIL", summary: `${broken.length} part(s) split inside a UTF-8 character`, evidence };
    const plain = parts.filter((h) => !h.pkiEncrypted);
    if (plain.length) return { status: "FAIL", summary: `${plain.length} part(s) not PKI-encrypted`, evidence };
    if (ctx.cfg.expect.chunkNumbering) {
      const nums = parts.map((h) => /^\[(\d+)\/(\d+)\] /.exec(h.text ?? ""));
      if (nums.some((m) => !m)) return { status: "FAIL", summary: "chunkNumbering is on but a part has no [i/n] prefix", evidence };
      const total = Number(nums[0]![2]);
      const seen = new Set(nums.map((m) => Number(m![1])));
      if (seen.size !== total || parts.length !== total) {
        return { status: "FAIL", summary: `numbered ${total} parts, heard ${parts.length} (missing ${[...Array(total).keys()].map((i) => i + 1).filter((i) => !seen.has(i)).join(",") || "none"})`, evidence };
      }
    }
    if (parts.length < 2) return { status: "INCONCLUSIVE", summary: "the agent's reply fit in one packet; chunking not exercised", evidence };
    return { status: "PASS", summary: `${parts.length} parts, all at most ${limit} B, valid UTF-8, PKI`, evidence };
  },
};

/**
 * True when the gateway radio's firmware drops a channel-key text DM to itself before any client
 * sees it: 2.7.15 and later (CVE-2025-53627 fix, Router.cpp "Rejecting legacy DM"; not in licensed
 * mode, where there is no PKI at all).
 */
export function firmwareRejectsLegacyDm(version: string | undefined): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!m) return false;
  const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return a > 2 || (a === 2 && (b > 7 || (b === 7 && c >= 15)));
}

export const weakDm: TestCase<MtContext> = {
  id: "weak-dm",
  title: "Channel-key DM: identity gate or weak-DM hold, never a silent turn",
  covers: ["#111", "#104", "CVE-2025-53627"],
  async run(ctx) {
    if (!ctx.peer.primaryChannel || expandable(ctx) === false) {
      return { status: "SKIP", summary: "the peer's primary channel has no key; a channel-key DM would be plaintext" };
    }
    const nonce = makeNonce();
    const text = agentPrompt(nonce, `Weak-DM test. Reply with only: ${nonce}`);
    const mark = ctx.tail.mark();
    const sentAt = Date.now();
    await ctx.peer.sendChannelKeyDm(gw(ctx), text, "weak-dm");
    const pid = idPattern(peerId(ctx));
    const gateRe = new RegExp(`identity gate drop DM ${pid} \\(reason=known-key-unverified`, "i");
    const holdRe = new RegExp(`held weak-encryption DM from ${pid} \\(grade=psk-grade code=(\\w+)`, "i");
    const anyRe = new RegExp(`(${gateRe.source})|(${holdRe.source})|(weak-encryption DM from ${pid})`, "i");
    const line = await ctx.tail.waitFor(mark, anyRe, ms(ctx, 60_000), ctx.signal);
    await sleep(Math.max(0, ms(ctx, 90_000) - (Date.now() - sentAt)), ctx.signal);
    const hold = line ? holdRe.exec(line) : null;
    const leaked = gatewayTexts(ctx, sentAt);
    const fw = ctx.cfg.gateway.firmware;
    if (!line && !leaked.length && firmwareRejectsLegacyDm(fw)) {
      return {
        status: "PASS",
        summary: `no reply; the gateway radio's firmware ${fw} rejects channel-key DMs to itself (2.7.15 and later, CVE-2025-53627 fix), so the plugin's gate and hold are not reachable over the air here (unit tests cover them)`,
      };
    }
    if (ctx.state.keyAnchored === undefined) {
      if (leaked.length) return { status: "FAIL", summary: "a channel-key DM was answered", evidence: leaked.map((h) => `packet ${h.id}`) };
      if (line && (gateRe.test(line) || hold)) return { status: "PASS", summary: "stopped before the agent (key book unreadable, so either the gate or the hold was acceptable)", evidence: [line] };
      return { status: "INCONCLUSIVE", summary: "no gate or hold line and no reply" };
    }
    if (ctx.state.keyAnchored) {
      if (leaked.length) return { status: "FAIL", summary: "a channel-key DM from a sender with a pinned key was answered", evidence: [line ?? "no gate line"] };
      if (line && gateRe.test(line)) return { status: "PASS", summary: "dropped at the identity gate (known-key-unverified), no reply", evidence: [line] };
      if (hold) return { status: "FAIL", summary: "held instead of dropped: a pinned sender's channel-key DM must not reach the hold", evidence: [line!] };
      return { status: "INCONCLUSIVE", summary: "no gate line and no reply (frame not decoded by the gateway radio? check that both share the primary channel)" };
    }
    if (ctx.cfg.expect.weakDmHold === "hold") {
      if (leaked.length) return { status: "FAIL", summary: "a weak DM was answered while weakDmHold is hold", evidence: leaked.map((h) => `packet ${h.id}`) };
      if (!hold) return { status: "INCONCLUSIVE", summary: "no hold line and no reply", evidence: line ? [line] : [] };
      const code = hold[1]!;
      if (!ctx.interactive) {
        return { status: "PASS", summary: `held with code ${code}, no reply. Clean up: send /meshtastic_deny ${code} from your owner chat (or let it expire)`, evidence: [line!] };
      }
      ctx.log(`ACTION: send "/meshtastic_approve ${code}" from your owner chat (WhatsApp or Telegram) within 10 minutes`);
      const approved = await waitForReply(ctx, sentAt, ms(ctx, 10 * 60_000), (h) => containsNonce(h, nonce));
      if (!approved) return { status: "INCONCLUSIVE", summary: `held with code ${code}; no reply within 10 min of the approve prompt`, evidence: [line!] };
      return { status: "PASS", summary: `held, approved by the owner, then answered (pki=${approved.pkiEncrypted})`, evidence: [line!, `reply packet ${approved.id}`] };
    }
    if (leaked.length) return { status: "PASS", summary: "weakDmHold off and no key anchor: admitted and answered (old behaviour, as configured)" };
    return { status: "INCONCLUSIVE", summary: "weakDmHold off, but no reply" };
  },
};

function expandable(ctx: MtContext): boolean {
  const psk = ctx.peer.primaryChannel?.psk;
  return !!psk && psk.length > 0 && !(psk.length === 1 && psk[0] === 0);
}

export const replayFresh: TestCase<MtContext> = {
  id: "replay-fresh",
  title: "Same packet id again inside 24 h: dropped as a duplicate, no turn",
  covers: ["durability dedupe", "#103"],
  async run(ctx) {
    const dm = ctx.state.dm;
    if (!dm) return { status: "SKIP", summary: "needs the DM from dm-pki" };
    const waitMs = ms(ctx, ctx.cfg.limits.replayDelayMin * 60_000) - (Date.now() - dm.sentAt);
    if (waitMs > 0) {
      ctx.log(`waiting ${(waitMs / 60_000 / ctx.timeScale).toFixed(1)} min so the gateway radio's own duplicate history lets packet ${dm.id} through`);
      await sleep(waitMs, ctx.signal);
    }
    const { sentAt, mark } = await sendAgentDm(ctx, dm.text, "replay-fresh", { id: dm.id });
    const re = new RegExp(`drop (duplicate inbound \\(sender ${idPattern(peerId(ctx))} packet ${dm.id}\\)|DM replay \\(sender ${idPattern(peerId(ctx))} packet ${dm.id})`, "i");
    const line = await ctx.tail.waitFor(mark, re, ms(ctx, 60_000), ctx.signal);
    await sleep(Math.max(0, ms(ctx, 90_000) - (Date.now() - sentAt)), ctx.signal);
    const leaked = silenceOutcome(ctx, sentAt, "replayed packet id");
    if (leaked) return leaked;
    if (!line) return { status: "INCONCLUSIVE", summary: "no drop line and no reply: the gateway radio probably still had the packet id in its own history" };
    return { status: "PASS", summary: "dropped by the plugin, no reply", evidence: [line] };
  },
};

export const replayOld: TestCase<MtContext> = {
  id: "replay-24h",
  title: "Replay of a DM from an earlier run, more than 24 h old: dropped, no turn",
  covers: ["#103"],
  async run(ctx) {
    const entry = ctx.ledger.pick(peerId(ctx), nodeIdOf(gw(ctx)), 24.5 * HOUR, 29 * DAY);
    if (!entry) return { status: "SKIP", summary: "no DM 24.5 h to 29 days old in the replay ledger; this run recorded one, replay it on a run tomorrow" };
    const { sentAt, mark } = await sendAgentDm(ctx, entry.text, "replay-24h", { id: entry.frameId });
    ctx.ledger.markReplayed(entry);
    const pid = idPattern(peerId(ctx));
    const replayRe = new RegExp(`drop DM replay \\(sender ${pid} packet ${entry.frameId}`, "i");
    const dupRe = new RegExp(`drop duplicate inbound \\(sender ${pid} packet ${entry.frameId}\\)`, "i");
    const line = await ctx.tail.waitFor(mark, new RegExp(`${replayRe.source}|${dupRe.source}`, "i"), ms(ctx, 60_000), ctx.signal);
    await sleep(Math.max(0, ms(ctx, 90_000) - (Date.now() - sentAt)), ctx.signal);
    const age = `${((Date.now() - entry.sentAt) / HOUR).toFixed(1)} h old`;
    const leaked = silenceOutcome(ctx, sentAt, `replay of a DM ${age}`);
    if (leaked) return leaked;
    if (!line) return { status: "INCONCLUSIVE", summary: `replayed packet ${entry.frameId} (${age}): no drop line and no reply (radio-level drop?)` };
    if (replayRe.test(line)) return { status: "PASS", summary: `replay of a DM ${age} dropped by the replay history`, evidence: [line] };
    return { status: "PASS", summary: `replay of a DM ${age} dropped by durability dedupe (window still open)`, evidence: [line] };
  },
};

export const outboundKnownKey: TestCase<MtContext> = {
  id: "cli-dm-known-key",
  title: "Operator DM to the peer via `openclaw message send`: arrives PKI-encrypted",
  covers: ["#104"],
  optIn: "cli",
  async run(ctx) {
    const nonce = makeNonce();
    const since = Date.now();
    const res = await openclawMessageSend({ bin: ctx.cfg.openclawBin, channel: "meshtastic", account: ctx.cfg.gateway.accountId, target: peerId(ctx), message: `RT ${nonce} operator DM` });
    if (res.code !== 0) return { status: "FAIL", summary: `openclaw message send exited ${res.code}`, evidence: [res.stderr.trim().slice(0, 300)] };
    const got = await waitForReply(ctx, since, ms(ctx, 120_000), (h) => containsNonce(h, nonce));
    if (!got) return { status: "INCONCLUSIVE", summary: "the CLI reported success, the peer heard nothing within 120 s" };
    if (!got.pkiEncrypted) return { status: "FAIL", summary: "the operator DM arrived without PKI", evidence: [`packet ${got.id}`] };
    return { status: "PASS", summary: "operator DM arrived PKI-encrypted", evidence: [`packet ${got.id}, ${got.payload.length} B`] };
  },
};

export const outboundUnknownKey: TestCase<MtContext> = {
  id: "cli-dm-unknown-key",
  title: "Operator DM to a node without a known key: refused, nothing on air",
  covers: ["#104"],
  optIn: "cli",
  async run(ctx) {
    // A node number nobody uses: !7e57xxxx with random low bits, checked against the peer's node list.
    let target = 0x7e570000 + Math.floor(Math.random() * 0xffff);
    while (ctx.peer.nodes.has(target)) target += 1;
    const res = await openclawMessageSend({ bin: ctx.cfg.openclawBin, channel: "meshtastic", account: ctx.cfg.gateway.accountId, target: nodeIdOf(target), message: "RT unknown-key test" });
    const out = `${res.stdout}\n${res.stderr}`;
    if (res.code === 0) return { status: "FAIL", summary: `a DM to ${nodeIdOf(target)} (no key anywhere) was reported as sent`, evidence: [out.trim().slice(0, 300)] };
    if (!/PKI|public key|not sent/i.test(out)) return { status: "INCONCLUSIVE", summary: `refused, but not with a PKI reason (exit ${res.code})`, evidence: [out.trim().slice(0, 300)] };
    return { status: "PASS", summary: `refused before air (exit ${res.code})`, evidence: [out.trim().split("\n").find((l) => /PKI|public key|not sent/i.test(l))!.slice(0, 200)] };
  },
};

export const airtimeLedger: TestCase<MtContext> = {
  id: "airtime-ledger",
  title: "Gateway airtime ledger covers every reply packet heard on air",
  covers: ["#98", "#99"],
  async run(ctx) {
    const heard = ctx.peer.heard.filter((h) => h.from === gw(ctx) && h.at >= ctx.runStartedAt && h.portnum === 1);
    if (heard.length === 0) return { status: "SKIP", summary: "no gateway DM heard in this run" };
    const observedMs = heard.reduce((s, h) => s + ctx.peer.airtimeMs(h.payload.length), 0);
    const doc = readJson(join(ctx.cfg.gateway.stateDir, `meshtastic-airtime-${ctx.cfg.gateway.accountId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`));
    const charged = ledgerChargedSince(doc, ctx.runStartedAt - 5_000);
    if (charged === undefined) return { status: "INCONCLUSIVE", summary: "gateway airtime ledger not readable (airtimeBudget off?)" };
    const ratio = charged / observedMs;
    const evidence = [`heard ${heard.length} gateway DM packet(s), ~${(observedMs / 1000).toFixed(1)} s on air; ledger charged ${(charged / 1000).toFixed(1)} s since run start (other traffic counts too)`];
    if (ratio < 0.9) return { status: "FAIL", summary: `ledger charged only ${(ratio * 100).toFixed(0)} % of the airtime heard`, evidence };
    return { status: "PASS", summary: `ledger covers the heard airtime (${(ratio * 100).toFixed(0)} %)`, evidence };
  },
};

export const turnBudget: TestCase<MtContext> = {
  id: "turn-budget",
  title: "Per-sender turn budget stops answering after the cap",
  covers: ["#80", "#98"],
  optIn: "stress",
  async run(ctx) {
    const windowMs = ms(ctx, 10 * 60_000);
    const cap = ctx.cfg.expect.perSenderTurns;
    const prior = ctx.state.answeredAt.filter((t) => Date.now() - t < windowMs).length;
    const toSend = Math.max(1, cap - prior + 1);
    const pid = idPattern(peerId(ctx));
    const dropRe = new RegExp(`drop inbound turn \\((sender|account) budget\\) account=\\S+ sender ${pid}|send rate limit|session budget|airtime budget`, "i");
    const mark = ctx.tail.mark();
    let answered = 0;
    let dropLine: string | undefined;
    for (let i = 1; i <= toSend && !ctx.signal.aborted; i++) {
      const nonce = makeNonce();
      const since = Date.now();
      await ctx.peer.sendDm(gw(ctx), agentPrompt(nonce, `Budget test ${i}/${toSend}. Reply only: ok`), { what: `turn-budget ${i}/${toSend}` });
      const reply = await waitForReply(ctx, since, ms(ctx, ctx.cfg.limits.replyTimeoutSec * 1000));
      if (reply) {
        answered += 1;
        ctx.state.answeredAt.push(since);
        await sleep(ms(ctx, 30_000), ctx.signal);
      }
      dropLine = ctx.tail.find(mark, dropRe);
      if (dropLine) break;
    }
    const evidence = [`turns answered earlier in the window ${prior}, in this case ${answered}, cap ${cap}`];
    if (dropLine) evidence.push(dropLine);
    if (prior + answered > cap) return { status: "FAIL", summary: `answered ${prior + answered} turns in 10 min, cap is ${cap}`, evidence };
    if (!dropLine) return { status: "INCONCLUSIVE", summary: "cap not reached or no drop line seen", evidence };
    return { status: "PASS", summary: `stopped at ${prior + answered} turns with a budget line`, evidence };
  },
};

export const ALL_CASES: TestCase<MtContext>[] = [
  preflight,
  radioHealth,
  heardStamps,
  dmPki,
  dashboardFeed,
  tapbackIn,
  chunking,
  weakDm,
  outboundKnownKey,
  outboundUnknownKey,
  replayOld,
  replayFresh,
  airtimeLedger,
  turnBudget,
];

/** The checks that transmit nothing: --dry-run. */
export const SILENT_CASES: TestCase<MtContext>[] = [preflight, radioHealth, heardStamps, dashboardFeed];

/** Between cases: let the air settle, then stop on any sign of trouble. */
export async function betweenCases(ctx: MtContext, troubleMark: LogMark): Promise<void> {
  await sleep(ctx.cfg.limits.pauseBetweenCasesSec * 1000, ctx.signal);
  if (ctx.peer.airUtilTx !== undefined && ctx.peer.airUtilTx > ctx.cfg.limits.maxPeerAirUtilTxPercent) {
    throw new SafetyStop(`peer airUtilTx ${ctx.peer.airUtilTx.toFixed(1)} % is above ${ctx.cfg.limits.maxPeerAirUtilTxPercent} %`);
  }
  const trouble = ctx.tail.since(troubleMark).find((l) => GATEWAY_TROUBLE_PATTERNS.some((re) => re.test(l)));
  if (trouble) throw new SafetyStop(`gateway.log shows trouble: ${trouble.slice(0, 200)}`);
  if (ctx.gatewayPid) {
    const now = await readGatewayPid(ctx.cfg.gateway.launchdLabel);
    if (now.pid !== ctx.gatewayPid) throw new SafetyStop(`gateway process changed (${ctx.gatewayPid} -> ${now.pid ?? "none"}): stopping`);
  }
}

