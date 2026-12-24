import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { crc32 } from "node:zlib";
import { keySha256OfBase64, resetApprovalKeysForTests } from "./approval-keys.js";
import { resetIdentityGateThrottleForTests } from "./identity-gate.js";
import { monitorMeshtasticProvider } from "./monitor.js";
import {
  flushNodeBookWrites,
  resetNodeBookForTests,
  setKeyBookPathForTests,
  setNodeBookPathForTests,
} from "./node-book.js";
import { clearMeshtasticRuntime, setMeshtasticRuntime } from "./runtime.js";
import { advert, pkiDm, startTcpNode } from "./test-fixtures/tcp-node.js";
import type { CoreConfig } from "./types.js";
import { handleWeakDmApprove, handleWeakDmDeny } from "./weak-dm-commands.js";
import { listHeldWeakDms, resetWeakDmHoldForTests, setWeakDmHoldPersistDirForTests } from "./weak-dm-hold.js";

const { notices, noticeOutcome } = vi.hoisted(() => ({
  notices: [] as string[],
  noticeOutcome: { value: "turn" },
}));
vi.mock("./weak-dm-notify.js", () => ({
  notifyOwnerInMainSession: async (params: { text: string }) => {
    notices.push(params.text);
    return noticeOutcome.value;
  },
}));

// The real monitor, TCP transport and inbound path against a simulated node.

const APPROVED = 2; // !00000002
const KEY_A = new Uint8Array(32).fill(0x11);
const KEY_B = new Uint8Array(32).fill(0x22);
const base64 = (key: Uint8Array) => Buffer.from(key).toString("base64");
const OWNER = {
  channel: "webchat",
  isAuthorizedSender: true,
  senderIsOwner: true,
  config: {},
};

describe("approvals and node keys, over a simulated node", () => {
  let node: Awaited<ReturnType<typeof startTcpNode>>;
  let turns: Array<Record<string, unknown>>;
  let abort: AbortController;
  let lines: string[];
  let store: string[];
  let dir: string;
  let running: Promise<unknown>;
  let packetId: number;

  const approvalFile = () => join(dir, "approvals.json");

  function useStateFiles(): void {
    setKeyBookPathForTests(join(dir, "keys.json"));
    setNodeBookPathForTests(join(dir, "nodes.json"));
    resetApprovalKeysForTests({ path: approvalFile() });
    setWeakDmHoldPersistDirForTests(dir);
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "approval-"));
    useStateFiles();
    resetIdentityGateThrottleForTests();
    notices.length = 0;
    noticeOutcome.value = "turn";
    store = [];
    packetId = 100;
    turns = [];
    lines = [];
    abort = new AbortController();
    const note = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    vi.spyOn(console, "log").mockImplementation(note);
    setMeshtasticRuntime({
      config: { current: () => ({}) },
      logging: {
        getChildLogger: () => ({ info: note, warn: note, error: note, debug: () => {} }),
        shouldLogVerbose: () => false,
      },
      channel: {
        activity: { record: () => {} },
        pairing: {
          readAllowFromStore: async () => store,
          upsertPairingRequest: async () => ({ code: "CODE", created: true }),
        },
        commands: { shouldHandleTextCommands: () => true },
        text: { hasControlCommand: (text: string) => text.startsWith("/") },
        mentions: { buildMentionRegexes: () => [], matchesMentionPatterns: () => false },
        inbound: {
          buildContext: (facts: Parameters<typeof buildChannelInboundEventContext>[0]) =>
            buildChannelInboundEventContext(facts),
          run: async (params: { adapter: { resolveTurn: () => { ctxPayload: Record<string, unknown> } } }) => {
            turns.push(params.adapter.resolveTurn().ctxPayload);
            return { dispatched: true };
          },
        },
      },
    } as never);
    node = await startTcpNode();
  });

  afterEach(async () => {
    abort.abort();
    await running;
    node.close();
    resetWeakDmHoldForTests();
    setWeakDmHoldPersistDirForTests(undefined);
    clearMeshtasticRuntime();
    resetNodeBookForTests();
    vi.restoreAllMocks();
  });

  async function start(settings: Record<string, unknown> = {}, root: Record<string, unknown> = {}) {
    lines.length = 0;
    abort = new AbortController();
    running = monitorMeshtasticProvider({
      config: {
        session: { dmScope: "per-channel-peer" },
        ...root,
        channels: {
          meshtastic: {
            transport: "tcp",
            host: "127.0.0.1",
            port: node.port,
            dmPolicy: "allowlist",
            allowFrom: ["!00000002"],
            ...settings,
          },
        },
      } as unknown as CoreConfig,
      runtime: { log: (l: string) => lines.push(l), error: (l: string) => lines.push(l) } as never,
      abortSignal: abort.signal,
    }).catch(() => undefined);
    await expect
      .poll(() => lines.some((l) => l.includes("connected to Meshtastic")), { timeout: 8_000 })
      .toBe(true);
  }

  /** A gateway restart: memory is gone, the state files stay. */
  async function restart(settings?: Record<string, unknown>, root?: Record<string, unknown>) {
    abort.abort();
    await running;
    flushNodeBookWrites();
    resetNodeBookForTests();
    resetWeakDmHoldForTests();
    useStateFiles();
    await start(settings, root);
  }

  /** Send a DM and wait until the plugin has decided what happens to it. */
  async function dm(
    key: Uint8Array,
    text: string,
    reactionTo?: number,
    from = APPROVED,
  ): Promise<"turn" | "held" | "other"> {
    const id = (packetId += 1);
    const before = turns.length;
    lines.length = 0;
    node.send(pkiDm(from, key, id, text, reactionTo));
    const decided = () =>
      turns.length > before ||
      lines.some((l) => /held DM with|identity gate drop|drop DM|reply sent|drop reaction/.test(l));
    // A pairing reply takes about 5 s per part here (the simulated node does not
    // confirm it), and how many parts it needs depends on the host's wording.
    await expect.poll(decided, { timeout: 25_000 }).toBe(true);
    if (turns.length > before) return "turn";
    return lines.some((l) => l.includes("held DM with an unconfirmed key")) ? "held" : "other";
  }

  const lastTurnHasCommands = () => turns.at(-1)?.CommandAuthorized === true;

  /** The keybook of a gateway that already knew the node, without an approval key file. */
  function knownFromBefore(key: Uint8Array): void {
    writeFileSync(
      join(dir, "keys.json"),
      JSON.stringify({
        version: 2,
        pins: [{ num: APPROVED, publicKey: base64(key), firstSeenAt: 1_790_000_000, lastSeenAt: 1_790_000_000 }],
        evicted: [],
        repins: [],
      }),
    );
  }

  it("holds DMs of an approved node until the owner accepts its key", async () => {
    await start();
    expect(lines.some((l) => l.includes("approved node(s) without a confirmed key: !00000002"))).toBe(true);
    expect(await dm(KEY_A, "hello")).toBe("held");
    expect(await dm(KEY_A, "/status")).toBe("held");
    expect(turns).toHaveLength(0);
    expect(notices[0]).toContain(base64(KEY_A));
    expect(notices.join()).not.toContain("hello");

    const reply = await handleWeakDmApprove({ ...OWNER, args: listHeldWeakDms()[0]!.code });
    expect(reply.text).toContain("Accepted key");
    await expect.poll(() => turns.length, { timeout: 10_000 }).toBe(1);
    expect(turns[0]).toMatchObject({ RawBody: "hello", CommandInterpretationSuppressed: true });

    expect(await dm(KEY_A, "/status")).toBe("turn");
    expect(lastTurnHasCommands()).toBe(true);

    await restart();
    expect(lines.some((l) => l.includes("without a confirmed key"))).toBe(false);
    expect(await dm(KEY_A, "/status")).toBe("turn");
  }, 30_000);

  it("a key first seen after the approval is not an accepted key, also after a restart", async () => {
    await start();
    node.send(advert(APPROVED, KEY_A, 50));
    expect(await dm(KEY_A, "/status")).toBe("held");
    await restart();
    expect(await dm(KEY_A, "/status")).toBe("held");
    expect(turns).toHaveLength(0);
  }, 30_000);

  it("a held DM can be accepted after a restart, and denying accepts nothing", async () => {
    await start();
    expect(await dm(KEY_A, "one")).toBe("held");
    expect(await dm(KEY_A, "two")).toBe("held");
    await restart();
    const [first, second] = listHeldWeakDms();
    await handleWeakDmDeny({ ...OWNER, args: first!.code });
    expect(await dm(KEY_A, "three")).toBe("held");
    await handleWeakDmApprove({ ...OWNER, args: second!.code });
    await expect.poll(() => turns.length, { timeout: 10_000 }).toBe(1);
    expect(await dm(KEY_A, "four")).toBe("turn");
  }, 30_000);

  it("a mesh sender cannot accept a key", async () => {
    await start();
    await dm(KEY_A, "hello");
    const code = listHeldWeakDms()[0]!.code;
    const reply = await handleWeakDmApprove({ ...OWNER, channel: "meshtastic", args: code });
    expect(reply.text).toContain("Only the owner");
    expect(listHeldWeakDms()).toHaveLength(1);
  }, 30_000);

  it("upgrade: a node with a key known from before works without a new approval", async () => {
    knownFromBefore(KEY_A);
    await start();
    expect(lines.some((l) => /approval of !00000002 tied to key fp=[0-9a-f]{12} \(start\)/.test(l))).toBe(true);
    expect(await dm(KEY_A, "/status")).toBe("turn");
    expect(lastTurnHasCommands()).toBe(true);
    expect(await dm(KEY_B, "/status")).toBe("other");
    expect(turns).toHaveLength(1);
  }, 30_000);

  it("upgrade: a paired node with a key known from before works without a new approval", async () => {
    knownFromBefore(KEY_A);
    store = ["!00000002"];
    await start({ dmPolicy: "pairing", allowFrom: [] });
    expect(await dm(KEY_A, "/status")).toBe("turn");
    expect(lines.some((l) => l.includes("(upgrade)"))).toBe(true);
  }, 30_000);

  it("pairing ties the approval to the key that asked for the code", async () => {
    await start({ dmPolicy: "pairing", allowFrom: [] });
    expect(await dm(KEY_A, "hello")).toBe("other");
    store = ["!00000002"];
    expect(await dm(KEY_A, "/status")).toBe("turn");
    expect(lines.some((l) => l.includes("(pairing)"))).toBe(true);
    expect(lastTurnHasCommands()).toBe(true);
  }, 60_000);

  it("a pairing store entry that no key asked for is held", async () => {
    store = ["!00000002"];
    await start({ dmPolicy: "pairing", allowFrom: [] });
    expect(await dm(KEY_A, "hello")).toBe("held");
  }, 30_000);

  it("after pkiRepin the owner accepts the new key", async () => {
    knownFromBefore(KEY_A);
    await start();
    expect(await dm(KEY_A, "hello")).toBe("turn");
    await restart({ pkiRepin: ["!00000002"] });
    expect(await dm(KEY_B, "hello")).toBe("held");
    expect(listHeldWeakDms()[0]!.unconfirmedKeySha256).toBe(keySha256OfBase64(base64(KEY_B)));
  }, 30_000);

  it("a mesh owner needs an accepted key too", async () => {
    await start(
      { dmPolicy: "open", allowFrom: ["*"] },
      { commands: { ownerAllowFrom: ["meshtastic:!00000002"] } },
    );
    node.send(advert(APPROVED, KEY_A, 50));
    expect(await dm(KEY_A, "/status")).toBe("held");
  }, 30_000);

  it("dmPolicy open: an unlisted node is admitted, a listed one needs its key", async () => {
    await start({ dmPolicy: "open", allowFrom: ["*"] });
    expect(await dm(KEY_A, "hello")).toBe("turn");
    await restart({ dmPolicy: "open", allowFrom: ["*", "!00000003"] });
    expect(await dm(KEY_A, "hello")).toBe("turn");
    resetApprovalKeysForTests({ path: approvalFile() });
    store = [];
    await restart({ dmPolicy: "open", allowFrom: ["*", "!00000002"] });
    // Added by the operator after the key was pinned: valid for that key.
    expect(await dm(KEY_A, "hello")).toBe("turn");
  }, 30_000);

  it("a key-bound pkiManuallyVerified entry needs no second approval", async () => {
    await start({ pkiManuallyVerified: [`!00000002=${base64(KEY_A)}`] });
    expect(lines.some((l) => l.includes("without a confirmed key"))).toBe(false);
    expect(await dm(KEY_A, "hello")).toBe("turn");
  }, 30_000);

  it('approvalIdentity "number" keeps the old behaviour', async () => {
    await start({ approvalIdentity: "number" });
    expect(lines.some((l) => l.includes("WARN approvalIdentity=number"))).toBe(true);
    expect(await dm(KEY_A, "hello")).toBe("turn");
  }, 30_000);

  it("a reaction from a node without an accepted key does not reach a session", async () => {
    await start();
    expect(await dm(KEY_A, "\u{1F44D}", 77)).toBe("other");
    expect(lines.some((l) => l.includes("approval-key-unconfirmed"))).toBe(true);
    expect(listHeldWeakDms()).toHaveLength(0);
  }, 30_000);

  it("a damaged approval key file never counts as an upgrade", async () => {
    knownFromBefore(KEY_A);
    writeFileSync(approvalFile(), "{ damaged");
    await start();
    expect(await dm(KEY_A, "hello")).toBe("held");
  }, 30_000);

  it("a lost keybook does not open an approval to another key", async () => {
    knownFromBefore(KEY_A);
    await start();
    expect(await dm(KEY_A, "hello")).toBe("turn");
    abort.abort();
    await running;
    flushNodeBookWrites();
    writeFileSync(join(dir, "keys.json"), "{}");
    resetNodeBookForTests();
    useStateFiles();
    await start();
    expect(await dm(KEY_B, "hello")).toBe("other");
    expect(lines.some((l) => l.includes("approval-key-mismatch"))).toBe(true);
    expect(JSON.parse(readFileSync(approvalFile(), "utf8")).bindings).toHaveLength(1);
  }, 30_000);

  // Firmware 2.8 keeps the key of a node and derives a new number from it.
  describe("after a node moved to firmware 2.8", () => {
    const NEW_A = crc32(KEY_A);
    const NEW_B = crc32(KEY_B);
    const hexId = (num: number) => `!${num.toString(16).padStart(8, "0")}`;

    it("keeps its DM approval under the new number and tells the owner once", async () => {
      knownFromBefore(KEY_A);
      await start();
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("turn");
      expect(await dm(KEY_A, "/status", undefined, NEW_A)).toBe("turn");
      expect(lastTurnHasCommands()).toBe(true);
      expect(turns.at(-1)).toMatchObject({ SenderId: hexId(NEW_A) });
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("!00000002");
      expect(notices[0]).toContain(hexId(NEW_A));
      expect(notices[0]).not.toContain("hello");
      await restart();
      expect(await dm(KEY_A, "again", undefined, NEW_A)).toBe("turn");
      expect(notices).toHaveLength(1);
    }, 30_000);

    it("tells the owner again when the notice could not be delivered", async () => {
      knownFromBefore(KEY_A);
      await start();
      noticeOutcome.value = "failed";
      expect(await dm(KEY_A, "one", undefined, NEW_A)).toBe("turn");
      noticeOutcome.value = "turn";
      expect(await dm(KEY_A, "two", undefined, NEW_A)).toBe("turn");
      expect(await dm(KEY_A, "three", undefined, NEW_A)).toBe("turn");
      expect(notices).toHaveLength(2);
    }, 30_000);

    it("works for an approval made by pairing", async () => {
      knownFromBefore(KEY_A);
      store = ["!00000002"];
      await start({ dmPolicy: "pairing", allowFrom: [] });
      expect(await dm(KEY_A, "hello")).toBe("turn");
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("turn");
    }, 30_000);

    it("works for a key-bound pkiManuallyVerified entry", async () => {
      await start({ pkiManuallyVerified: [`!00000002=${base64(KEY_A)}`] });
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("turn");
      expect(await dm(KEY_B, "hello", undefined, NEW_B)).toBe("other");
    }, 30_000);

    it("does not accept another key, or another number for the approved key", async () => {
      knownFromBefore(KEY_A);
      await start();
      expect(await dm(KEY_B, "hello", undefined, NEW_B)).toBe("other");
      expect(await dm(KEY_A, "hello", undefined, 0x1234)).toBe("other");
      expect(turns).toHaveLength(0);
      expect(notices).toHaveLength(0);
    }, 30_000);

    it("does not count an approval whose key the owner never accepted", async () => {
      await start();
      expect(await dm(KEY_A, "hello")).toBe("held");
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("other");
      expect(turns).toHaveLength(0);
    }, 30_000);

    it("ends when the old approval is removed", async () => {
      knownFromBefore(KEY_A);
      await start();
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("turn");
      await restart({ allowFrom: ["!00000003"] });
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("other");
    }, 30_000);

    it("ends when the old number is re-pinned", async () => {
      knownFromBefore(KEY_A);
      await start();
      await restart({ pkiRepin: ["!00000002"] });
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("other");
    }, 30_000);

    it("ties an approval of the new number to the same key, so the old entry can go", async () => {
      knownFromBefore(KEY_A);
      await start({ allowFrom: ["!00000002", hexId(NEW_A)] });
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("turn");
      expect(notices).toHaveLength(0);
      await restart({ allowFrom: [hexId(NEW_A)] });
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("turn");
    }, 30_000);

    it("never moves owner rights", async () => {
      knownFromBefore(KEY_A);
      const root = { commands: { ownerAllowFrom: ["meshtastic:!00000002"] } };
      await start({}, root);
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("turn");
      expect(notices[0]).toContain("Owner rights do not move");
      await restart({ allowFrom: ["!00000003"] }, root);
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("other");
    }, 30_000);

    it("a new number listed as mesh owner still needs an accepted key", async () => {
      knownFromBefore(KEY_A);
      const root = { commands: { ownerAllowFrom: [`meshtastic:${hexId(NEW_A)}`] } };
      await start({ allowFrom: ["!00000002", hexId(NEW_A)] }, root);
      node.send(advert(NEW_A, KEY_A, 50));
      expect(await dm(KEY_A, "/status", undefined, NEW_A)).toBe("held");
      expect(await dm(KEY_A, "/status", undefined, NEW_A)).toBe("held");
      expect(turns).toHaveLength(0);
    }, 30_000);

    it('is off with approvalIdentity "number"', async () => {
      knownFromBefore(KEY_A);
      await start();
      await restart({ approvalIdentity: "number" });
      expect(await dm(KEY_A, "hello", undefined, NEW_A)).toBe("other");
    }, 30_000);
  });
});
