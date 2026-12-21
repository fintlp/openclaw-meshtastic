import { sanitizeForPlainText } from "openclaw/plugin-sdk/channel-outbound";

/**
 * The plugin chunks outbound text itself (src/send.ts: byte-accurate, capped
 * at the 221-byte payload, optional [n/N] numbering). The host must not
 * pre-chunk, or a long reply would reach the plugin as separate sends and
 * could never be numbered as one sequence (port of openclaw-meshcore #39,
 * issue #2). textChunkLimit stays declared because the host's block-streaming
 * layer reads it to size live-reply coalescing.
 */
export const meshtasticOutboundBaseAdapter = {
  // The CLI hands `openclaw message send` to the running gateway. With "direct"
  // the CLI process opens its own connection to the node, and a node serves one
  // client, so the gateway would lose its link.
  deliveryMode: "gateway" as const,
  chunker: null,
  chunkerMode: "text" as const,
  textChunkLimit: 200,
  sanitizeText: ({ text }: { text: string }) => sanitizeForPlainText(text),
};
