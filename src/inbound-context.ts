import type { buildChannelInboundEventContext } from "openclaw/plugin-sdk/channel-inbound";
import type { MeshtasticInboundMessage } from "./types.js";

const CHANNEL_ID = "meshtastic" as const;

export type MeshtasticInboundContextParams = Parameters<typeof buildChannelInboundEventContext>[0];

/**
 * Facts for `runtime.channel.inbound.buildContext` (the replacement for the
 * deprecated `runtime.channel.reply.finalizeInboundContext`). Port of
 * openclaw-meshcore src/inbound-context.ts.
 *
 * The resulting context keeps every field the legacy literal produced, with
 * the same values. The builder adds a few host-owned fields on top (ChatId,
 * AgentId, BodyForCommands, InboundEventKind, InboundAccessAuthorized). The
 * equivalence is pinned by inbound-context.test.ts against the real host.
 */
export function buildMeshtasticInboundContextParams(params: {
  message: MeshtasticInboundMessage;
  /** Account id the route resolved (the legacy literal used route.accountId). */
  accountId: string;
  agentId: string;
  sessionKey: string;
  peerId: string;
  /** Envelope-formatted body. */
  body: string;
  rawBody: string;
  wasMentioned: boolean;
  commandAuthorized: boolean;
  /** #33: the identity gate stripped command rights for this turn. */
  suppressCommands: boolean;
  groupSystemPrompt?: string;
  channelStructuredContext: unknown[];
}): MeshtasticInboundContextParams {
  const { message } = params;
  const fromLabel = message.isGroup ? message.target : message.senderId;
  const to = `meshtastic:${params.peerId}`;
  return {
    channel: CHANNEL_ID,
    accountId: params.accountId,
    provider: CHANNEL_ID,
    surface: CHANNEL_ID,
    messageId: message.messageId,
    timestamp: message.timestamp,
    from: message.isGroup
      ? `meshtastic:channel:${message.target}`
      : `meshtastic:${message.senderId}`,
    sender: {
      id: message.senderId,
      name: message.senderId,
    },
    conversation: {
      kind: message.isGroup ? "group" : "direct",
      id: fromLabel,
      label: fromLabel,
    },
    route: {
      agentId: params.agentId,
      accountId: params.accountId,
      routeSessionKey: params.sessionKey,
    },
    reply: {
      to,
      originatingTo: to,
      replyToId: message.replyToId,
    },
    message: {
      body: params.body,
      rawBody: params.rawBody,
      commandBody: params.rawBody,
    },
    access: {
      commands: { authorized: params.suppressCommands ? false : params.commandAuthorized },
      ...(message.isGroup
        ? { mentions: { canDetectMention: true, wasMentioned: params.wasMentioned } }
        : {}),
    },
    extra: {
      GroupSystemPrompt: message.isGroup ? params.groupSystemPrompt : undefined,
      // #33: tell the host to skip command interpretation when the gate
      // stripped command rights (OpenClaw >= 2026.10.5 honours the flag).
      ...(params.suppressCommands ? { CommandInterpretationSuppressed: true } : {}),
      ChannelStructuredContext:
        params.channelStructuredContext.length > 0 ? params.channelStructuredContext : undefined,
    },
  } as MeshtasticInboundContextParams;
}
