import { resolveChannelStreamingBlockEnabled } from "openclaw/plugin-sdk/channel-outbound";

/**
 * Per-channel block streaming switch, read from `streaming.block.enabled`
 * (the host's channel config shape since OpenClaw 2026.10.5).
 *
 * Returns the value for replyOptions.disableBlockStreaming: `true` when the
 * operator turned block streaming off, `false` when they turned it on, and
 * `undefined` when nothing is set, so the host default applies.
 *
 * The plugin used to read a top-level `blockStreaming` key, which the channel
 * schema never accepted, so the operator's choice was ignored.
 */
export function resolveMeshtasticDisableBlockStreaming(
  config: { streaming?: unknown } | null | undefined,
): boolean | undefined {
  const enabled = resolveChannelStreamingBlockEnabled(config);
  return typeof enabled === "boolean" ? !enabled : undefined;
}
