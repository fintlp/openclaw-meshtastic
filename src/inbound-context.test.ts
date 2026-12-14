import { describe, expect, it } from "vitest";
import { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime";
import { buildMeshtasticInboundContextParams } from "./inbound-context.js";
import type { MeshtasticInboundMessage } from "./types.js";

// Port of openclaw-meshcore inbound-context.test.ts. Fields the context
// builder adds on top of the legacy literal: new keys, never changes to keys
// the plugin already set.
const BUILDER_ONLY_KEYS = new Set([
  "AgentId",
  "BodyForCommands",
  "ChatId",
  "InboundAccessAuthorized",
  "InboundEventKind",
  // Empty attachment list; mesh messages carry no media.
  "media",
]);

function message(overrides: Partial<MeshtasticInboundMessage> = {}): MeshtasticInboundMessage {
  return {
    messageId: "4242",
    target: "!00000002",
    senderNodeNum: 2,
    senderId: "!00000002",
    text: "hello",
    timestamp: 1_765_000_000_000,
    isGroup: false,
    meshChannel: 0,
    ...overrides,
  };
}

type Case = {
  name: string;
  message: MeshtasticInboundMessage;
  wasMentioned: boolean;
  commandAuthorized: boolean;
  suppressCommands: boolean;
  groupSystemPrompt?: string;
  structured: unknown[];
};

// The literal src/inbound.ts passed to finalizeInboundContext before the
// migration, kept here as the reference.
function legacyContext(c: Case, body: string) {
  const m = c.message;
  const peerId = m.isGroup ? m.target : m.senderId;
  const fromLabel = m.isGroup ? m.target : m.senderId;
  return {
    Body: body,
    RawBody: m.text,
    CommandBody: m.text,
    From: m.isGroup ? `meshtastic:channel:${m.target}` : `meshtastic:${m.senderId}`,
    To: `meshtastic:${peerId}`,
    SessionKey: "agent:main:meshtastic:direct:x",
    AccountId: "default",
    ChatType: m.isGroup ? "group" : "direct",
    ConversationLabel: fromLabel,
    SenderName: m.senderId,
    SenderId: m.senderId,
    GroupSubject: m.isGroup ? m.target : undefined,
    GroupSystemPrompt: m.isGroup ? c.groupSystemPrompt : undefined,
    Provider: "meshtastic",
    Surface: "meshtastic",
    WasMentioned: m.isGroup ? c.wasMentioned : undefined,
    MessageSid: m.messageId,
    Timestamp: m.timestamp,
    OriginatingChannel: "meshtastic",
    OriginatingTo: `meshtastic:${peerId}`,
    CommandAuthorized: c.suppressCommands ? false : c.commandAuthorized,
    ...(c.suppressCommands ? { CommandInterpretationSuppressed: true } : {}),
    ReplyToId: m.replyToId,
    ChannelStructuredContext: c.structured.length > 0 ? c.structured : undefined,
  };
}

function definedEntries(ctx: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(ctx).filter(([, v]) => v !== undefined));
}

const identity = [
  { label: "Meshtastic Sender Identity", source: "meshtastic", type: "mesh_sender_identity", payload: { grade: "pki-verified" } },
];

const cases: Case[] = [
  { name: "direct message", message: message(), wasMentioned: false, commandAuthorized: false, suppressCommands: false, structured: identity },
  { name: "authorized command with reply id", message: message({ text: "/status", replyToId: "4241" }), wasMentioned: false, commandAuthorized: true, suppressCommands: false, structured: identity },
  { name: "command stripped by the identity gate", message: message({ text: "/status" }), wasMentioned: false, commandAuthorized: true, suppressCommands: true, structured: identity },
  { name: "direct message without structured context", message: message(), wasMentioned: false, commandAuthorized: false, suppressCommands: false, structured: [] },
  {
    name: "group message with mention and system prompt",
    message: message({ isGroup: true, target: "channel:1", meshChannel: 1, channelKey: "private" }),
    wasMentioned: true,
    commandAuthorized: false,
    suppressCommands: true,
    groupSystemPrompt: "Be brief.",
    structured: identity,
  },
];

describe("meshtastic inbound context builder", () => {
  for (const c of cases) {
    it(`matches the legacy finalized context: ${c.name}`, () => {
      const body = `[Meshtastic ${c.message.senderId}] ${c.message.text}`;
      const legacy = definedEntries(
        finalizeInboundContext(legacyContext(c, body)) as Record<string, unknown>,
      );
      const built = definedEntries(
        buildChannelInboundEventContext(
          buildMeshtasticInboundContextParams({
            message: c.message,
            accountId: "default",
            agentId: "main",
            sessionKey: "agent:main:meshtastic:direct:x",
            peerId: c.message.isGroup ? c.message.target : c.message.senderId,
            body,
            rawBody: c.message.text,
            wasMentioned: c.wasMentioned,
            commandAuthorized: c.commandAuthorized,
            suppressCommands: c.suppressCommands,
            groupSystemPrompt: c.groupSystemPrompt,
            channelStructuredContext: c.structured,
          }),
        ) as Record<string, unknown>,
      );
      for (const [key, value] of Object.entries(legacy)) {
        expect(built[key], key).toEqual(value);
      }
      for (const key of Object.keys(built).filter((k) => !(k in legacy))) {
        expect(BUILDER_ONLY_KEYS.has(key), `unexpected new key ${key}`).toBe(true);
      }
      expect(built.InboundAccessAuthorized).toBe(true);
      expect(built.media ?? []).toEqual([]);
    });
  }
});
