import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedMeshtasticAccount } from "./accounts.js";
import { handleMeshtasticInbound } from "./inbound.js";
import type { RuntimeEnv } from "./runtime-api.js";
import { clearMeshtasticRuntime, setMeshtasticRuntime } from "./runtime.js";
import type { CoreConfig, MeshtasticInboundMessage, MeshtasticSenderIdentity } from "./types.js";
import {
  formatWeakDmAlert,
  holdWeakDm,
  listHeldWeakDms,
  registerWeakDmReleaser,
  resetWeakDmHoldForTests,
  WEAK_DM_HOLD_MAX_PER_ACCOUNT,
  WEAK_DM_HOLD_MAX_PER_SENDER,
  WEAK_DM_HOLD_TTL_MS,
} from "./weak-dm-hold.js";
import { handleWeakDmApprove, handleWeakDmDeny, isWeakDmApprover } from "./weak-dm-commands.js";

// Weak-encryption DM hold: a DM that did not arrive PKI-encrypted never
// reaches the agent until the owner approves that one message.

const { notifyMock } = vi.hoisted(() => ({
  notifyMock: vi.fn(async () => "turn" as const),
}));
vi.mock("./weak-dm-notify.js", () => ({ notifyOwnerInMainSession: notifyMock }));

const {
  buildMentionRegexesMock,
  hasControlCommandMock,
  matchesMentionPatternsMock,
  readAllowFromStoreMock,
  shouldHandleTextCommandsMock,
  upsertPairingRequestMock,
} = vi.hoisted(() => ({
  buildMentionRegexesMock: vi.fn(() => []),
  hasControlCommandMock: vi.fn(() => false),
  matchesMentionPatternsMock: vi.fn(() => false),
  readAllowFromStoreMock: vi.fn(async () => []),
  shouldHandleTextCommandsMock: vi.fn(() => false),
  upsertPairingRequestMock: vi.fn(async () => ({ code: "CODE", created: true })),
}));

vi.mock("./send.js", () => ({
  sendMessageMeshtastic: vi.fn(async () => ({
    messageId: "1",
    target: "!00000002",
    receipt: { kind: "text" },
  })),
}));

function createRuntimeEnv() {
  return { log: vi.fn(), error: vi.fn() } as unknown as RuntimeEnv;
}

const DEFAULT_TEST_ACCOUNT_CONFIG = {
  dmPolicy: "allowlist",
  allowFrom: ["!00000002"],
  groupPolicy: "disabled",
  channels: [0],
};

function createAccount(overrides?: Partial<ResolvedMeshtasticAccount>): ResolvedMeshtasticAccount {
  return {
    accountId: "default",
    enabled: true,
    configured: true,
    host: "192.0.2.10",
    port: 4403,
    tls: false,
    config: {
      dmPolicy: "allowlist",
      allowFrom: ["!00000002"],
      groupPolicy: "disabled",
      channels: [0],
    },
    ...overrides,
  } as ResolvedMeshtasticAccount;
}

function createMessage(
  senderIdentity?: MeshtasticSenderIdentity,
  overrides?: Partial<MeshtasticInboundMessage>,
): MeshtasticInboundMessage {
  return {
    messageId: "42",
    target: "!00000002",
    senderNodeNum: 2,
    senderId: "!00000002",
    text: "fixture body",
    timestamp: 1790000000000,
    isGroup: false,
    meshChannel: 0,
    ...(senderIdentity ? { senderIdentity } : {}),
    ...overrides,
  };
}

function installDispatchRuntime(capture: { ctxPayload?: Record<string, unknown> }) {
  const inboundRun = vi.fn(async () => ({ dispatched: true }));
  setMeshtasticRuntime({
    channel: {
      pairing: {
        readAllowFromStore: readAllowFromStoreMock,
        upsertPairingRequest: upsertPairingRequestMock,
      },
      commands: { shouldHandleTextCommands: shouldHandleTextCommandsMock },
      text: { hasControlCommand: hasControlCommandMock },
      mentions: {
        buildMentionRegexes: buildMentionRegexesMock,
        matchesMentionPatterns: matchesMentionPatternsMock,
      },
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          agentId: "meshtastic",
          sessionKey: "meshtastic:direct:!00000002",
          accountId: "default",
        })),
      },
      reply: {
        finalizeInboundContext: vi.fn((ctx: Record<string, unknown>) => {
          capture.ctxPayload = ctx;
          return ctx;
        }),
        resolveEnvelopeFormatOptions: vi.fn(() => ({})),
        formatAgentEnvelope: vi.fn(({ body }: { body: string }) => ({
          storePath: "/tmp/sessions.json",
          body,
        })),
        dispatchReplyWithBufferedBlockDispatcher: vi.fn(),
      },
      inbound: { run: inboundRun },
      session: {
        recordInboundSession: vi.fn(),
        resolveStorePath: vi.fn(() => "/tmp/sessions.json"),
        readSessionUpdatedAt: vi.fn(() => undefined),
      },
    },
    config: {
      current: () => ({ channels: { meshtastic: { host: "192.0.2.10" } } }),
    },
  } as never);
  return inboundRun;
}

const CFG = { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig;
const SECRET_TEXT = "fixture body";

async function deliver(params: {
  identity?: MeshtasticSenderIdentity;
  account?: ResolvedMeshtasticAccount;
  message?: Partial<MeshtasticInboundMessage>;
  approved?: boolean;
}) {
  const capture: { ctxPayload?: Record<string, unknown> } = {};
  const inboundRun = installDispatchRuntime(capture);
  const runtime = createRuntimeEnv();
  await handleMeshtasticInbound({
    message: createMessage(params.identity, params.message),
    account: params.account ?? createAccount(),
    config: CFG,
    runtime,
    sendReply: vi.fn(async () => undefined),
    ...(params.approved ? { weakDmApproved: true } : {}),
  });
  return { inboundRun, runtime };
}

function ownerCtx(overrides: Record<string, unknown> = {}) {
  return {
    channel: "whatsapp",
    senderId: "+436641234567",
    isAuthorizedSender: true,
    config: { commands: { ownerAllowFrom: ["whatsapp:+436641234567", "meshtastic:!00000009"] } },
    commandBody: "",
    ...overrides,
  } as never;
}

beforeEach(() => {
  resetWeakDmHoldForTests();
  notifyMock.mockClear();
});

afterEach(() => {
  clearMeshtasticRuntime();
});

describe("weak-encryption DM hold", () => {
  it("holds a psk-grade DM by default: no agent turn, owner told without the text", async () => {
    const { inboundRun, runtime } = await deliver({ identity: { grade: "psk-grade" } });
    expect(inboundRun).not.toHaveBeenCalled();
    const held = listHeldWeakDms();
    expect(held).toHaveLength(1);
    expect(held[0]!.senderId).toBe("!00000002");
    expect(notifyMock).toHaveBeenCalledTimes(1);
    const note = (notifyMock.mock.calls[0] as unknown as [{ text: string; contextKey: string }])[0];
    expect(note.text).not.toContain(SECRET_TEXT);
    expect(note.text).toContain(`/meshtastic_approve ${held[0]!.code}`);
    expect(note.text).toContain("do not interact");
    expect(note.text).not.toMatch(/\u2014/);
    const logs = (runtime.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(logs.some((l) => l.includes("held weak-encryption DM") && !l.includes(SECRET_TEXT))).toBe(true);
  });

  it("holds a DM without any identity annotation (fail closed)", async () => {
    const { inboundRun } = await deliver({});
    expect(inboundRun).not.toHaveBeenCalled();
    expect(listHeldWeakDms()).toHaveLength(1);
  });

  it("does not hold a PKI-encrypted DM", async () => {
    const { inboundRun } = await deliver({ identity: { grade: "pki-verified", keyFp: "abcd" } });
    expect(inboundRun).toHaveBeenCalledTimes(1);
    expect(listHeldWeakDms()).toHaveLength(0);
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("weakDmHold off restores the old behaviour", async () => {
    const account = createAccount({
      config: { ...DEFAULT_TEST_ACCOUNT_CONFIG, weakDmHold: "off" },
    } as Partial<ResolvedMeshtasticAccount>);
    const { inboundRun } = await deliver({ identity: { grade: "psk-grade" }, account });
    expect(inboundRun).toHaveBeenCalledTimes(1);
    expect(listHeldWeakDms()).toHaveLength(0);
  });

  it("an approved release reaches the agent through the normal gates", async () => {
    const { inboundRun } = await deliver({ identity: { grade: "psk-grade" }, approved: true });
    expect(inboundRun).toHaveBeenCalledTimes(1);
  });

  it("an approved release is still refused when the access policy refuses the sender", async () => {
    const account = createAccount({
      config: { ...DEFAULT_TEST_ACCOUNT_CONFIG, allowFrom: ["!00000003"] },
    } as Partial<ResolvedMeshtasticAccount>);
    const { inboundRun } = await deliver({ identity: { grade: "psk-grade" }, account, approved: true });
    expect(inboundRun).not.toHaveBeenCalled();
  });

  it("does not hold or alert for a sender the access policy drops", async () => {
    const account = createAccount({
      config: { ...DEFAULT_TEST_ACCOUNT_CONFIG, allowFrom: ["!00000003"] },
    } as Partial<ResolvedMeshtasticAccount>);
    await deliver({ identity: { grade: "psk-grade" }, account });
    expect(listHeldWeakDms()).toHaveLength(0);
    expect(notifyMock).not.toHaveBeenCalled();
  });

  it("a retransmission of a held packet is held once and alerts once", async () => {
    await deliver({ identity: { grade: "psk-grade" } });
    await deliver({ identity: { grade: "psk-grade" } });
    expect(listHeldWeakDms()).toHaveLength(1);
    expect(notifyMock).toHaveBeenCalledTimes(1);
  });

  it("caps held DMs per sender and drops the rest without an alert", async () => {
    for (let i = 0; i < WEAK_DM_HOLD_MAX_PER_SENDER + 2; i += 1) {
      await deliver({ identity: { grade: "psk-grade" }, message: { messageId: String(100 + i) } });
    }
    expect(listHeldWeakDms()).toHaveLength(WEAK_DM_HOLD_MAX_PER_SENDER);
    expect(notifyMock).toHaveBeenCalledTimes(WEAK_DM_HOLD_MAX_PER_SENDER);
  });
});

describe("hold store", () => {
  const msg = (num: number, id: string): MeshtasticInboundMessage => ({
    messageId: id,
    target: `!${num.toString(16).padStart(8, "0")}`,
    senderNodeNum: num,
    senderId: `!${num.toString(16).padStart(8, "0")}`,
    text: SECRET_TEXT,
    timestamp: 0,
    isGroup: false,
    meshChannel: 0,
  });

  it("caps per account", () => {
    for (let i = 0; i < WEAK_DM_HOLD_MAX_PER_ACCOUNT; i += 1) {
      expect(holdWeakDm({ accountId: "a", message: msg(10 + i, "1"), grade: "psk-grade" }).status).toBe("held");
    }
    expect(holdWeakDm({ accountId: "a", message: msg(99, "1"), grade: "psk-grade" }).status).toBe(
      "account-full",
    );
    expect(holdWeakDm({ accountId: "b", message: msg(99, "1"), grade: "psk-grade" }).status).toBe("held");
  });

  it("expires after 24 hours", () => {
    holdWeakDm({ accountId: "a", message: msg(5, "1"), grade: "psk-grade", now: 0 });
    expect(listHeldWeakDms(WEAK_DM_HOLD_TTL_MS - 1)).toHaveLength(1);
    expect(listHeldWeakDms(WEAK_DM_HOLD_TTL_MS)).toHaveLength(0);
  });

  it("codes are 6 characters without look-alike letters", () => {
    const r = holdWeakDm({ accountId: "a", message: msg(5, "1"), grade: "psk-grade" });
    expect(r.status).toBe("held");
    if (r.status === "held") {
      expect(r.entry.code).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
      const note = formatWeakDmAlert(r.entry, 1);
      expect(note).not.toContain(SECRET_TEXT);
    }
  });
});

describe("owner approve and deny", () => {
  const message: MeshtasticInboundMessage = {
    messageId: "7",
    target: "!00000002",
    senderNodeNum: 2,
    senderId: "!00000002",
    text: SECRET_TEXT,
    timestamp: 0,
    isGroup: false,
    meshChannel: 0,
  };

  function holdOne(): string {
    const r = holdWeakDm({ accountId: "default", message, grade: "psk-grade" });
    if (r.status !== "held") throw new Error("not held");
    return r.entry.code;
  }

  it("accepts only owners on a non-mesh channel", () => {
    expect(isWeakDmApprover(ownerCtx())).toBe(true);
    expect(isWeakDmApprover(ownerCtx({ senderId: "+4300000000" }))).toBe(false);
    expect(isWeakDmApprover(ownerCtx({ isAuthorizedSender: false }))).toBe(false);
    expect(isWeakDmApprover(ownerCtx({ channel: "meshtastic", senderId: "!00000009" }))).toBe(false);
    expect(isWeakDmApprover(ownerCtx({ channel: "meshcore" }))).toBe(false);
    expect(
      isWeakDmApprover(ownerCtx({ config: { commands: { ownerAllowFrom: ["whatsapp:*", "*"] } } })),
    ).toBe(false);
    expect(isWeakDmApprover(ownerCtx({ senderId: "x", senderIsOwner: true }))).toBe(true);
    expect(isWeakDmApprover(ownerCtx({ channel: "meshtastic", senderIsOwner: true }))).toBe(false);
  });

  it("approve releases exactly that one message once", async () => {
    const code = holdOne();
    const release = vi.fn(async () => undefined);
    registerWeakDmReleaser("default", release);
    const res = await handleWeakDmApprove(ownerCtx({ args: ` ${code.toLowerCase()} ` }));
    expect(res.text).toContain("Released");
    expect(release).toHaveBeenCalledTimes(1);
    expect((release.mock.calls[0] as unknown as [MeshtasticInboundMessage])[0].messageId).toBe("7");
    const again = await handleWeakDmApprove(ownerCtx({ args: code }));
    expect(again.text).toContain("No held message");
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("a refused sender cannot approve and the message stays held", async () => {
    const code = holdOne();
    const release = vi.fn(async () => undefined);
    registerWeakDmReleaser("default", release);
    const res = await handleWeakDmApprove(ownerCtx({ channel: "meshtastic", args: code }));
    expect(res.text).toContain("Only the owner");
    expect(release).not.toHaveBeenCalled();
    expect(listHeldWeakDms()).toHaveLength(1);
  });

  it("deny discards without releasing", async () => {
    const code = holdOne();
    const release = vi.fn(async () => undefined);
    registerWeakDmReleaser("default", release);
    const res = await handleWeakDmDeny(ownerCtx({ args: code }));
    expect(res.text).toContain("Discarded");
    expect(release).not.toHaveBeenCalled();
    expect(listHeldWeakDms()).toHaveLength(0);
  });

  it("without a code, lists held DMs without their text", async () => {
    holdOne();
    const res = await handleWeakDmApprove(ownerCtx());
    expect(res.text).toContain("!00000002");
    expect(res.text).not.toContain(SECRET_TEXT);
  });

  it("approve with no running account discards and says so", async () => {
    const code = holdOne();
    const res = await handleWeakDmApprove(ownerCtx({ args: code }));
    expect(res.text).toContain("not running");
    expect(listHeldWeakDms()).toHaveLength(0);
  });
});
