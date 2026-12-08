import { normalizeMeshtasticAllowlist, formatMeshtasticNodeId } from "./normalize.js";

/**
 * Sender-side "OK to MQTT" consent (firmware 2.5+).
 *
 * Every Meshtastic Data payload carries a `bitfield` set by the sender. Bit 0
 * says whether the sender allows the message to be forwarded to the internet
 * (an MQTT broker). Firmware uplinks only when the bit is set; a payload
 * without a bitfield (firmware before 2.5) counts as "not OK"
 * (meshtastic/firmware src/mqtt/MQTT.cpp, MQTT::onSend).
 *
 * The group log is read by the owner's agent, and that sends the text to a
 * model provider. Operators who want the digest to honour the same signal
 * turn on groupLog.respectOkToMqtt (default off: every admitted text is logged).
 */
export const BITFIELD_OK_TO_MQTT_MASK = 0x01;

/** True when the sender set OK to MQTT. A missing bitfield means no. */
export function senderAllowsInternet(bitfield: number | undefined): boolean {
  return typeof bitfield === "number" && (bitfield & BITFIELD_OK_TO_MQTT_MASK) !== 0;
}

// The published Meshtastic default channel key (single-byte PSK 1, "AQ==")
// as full bytes. Kept here because the plugin no longer has a crypto module (#89).
const DEFAULT_KEY = new Uint8Array([
  0xd4, 0xf1, 0xbb, 0x3a, 0x20, 0x29, 0x07, 0x59, 0xf0, 0xbc, 0xff, 0xab, 0xcf, 0x4e, 0x69, 0x01,
]);

/**
 * True when a channel's key is public: no encryption (empty or 0x00), the
 * published default key (single byte 1) or one of its single-byte variants
 * (2..10), or the default key pasted as full bytes. Anyone in range can read
 * such a channel. A custom 16- or 32-byte key is private.
 */
export function isPublicChannelPsk(rawPsk: Uint8Array | undefined): boolean {
  if (!rawPsk || rawPsk.length <= 1) {
    return true;
  }
  if (rawPsk.length === DEFAULT_KEY.length) {
    return rawPsk.every((byte, i) => byte === DEFAULT_KEY[i]);
  }
  return false;
}

export type OkToMqttPolicy = {
  /** Honour the sender's OK-to-MQTT bit on public-key channels (default false). */
  respect: boolean;
  /** Node ids (canonical "!xxxxxxxx") that are always logged, e.g. the owner's own handhelds. */
  ownNodes: Set<string>;
};

export function resolveOkToMqttPolicy(config?: {
  respectOkToMqtt?: boolean;
  ownNodes?: Array<string | number>;
}): OkToMqttPolicy {
  return {
    respect: config?.respectOkToMqtt ?? false,
    ownNodes: new Set(normalizeMeshtasticAllowlist(config?.ownNodes)),
  };
}

/**
 * Whether an admitted channel text may be written to the group log.
 *
 * - Policy off: always.
 * - Sender on the ownNodes list: always.
 * - Channel known to use a private (custom) key: always; its members got the
 *   key on purpose, and firmware treats such channels the same way.
 * - Public-key channel, or a channel whose key is not known yet: only when
 *   the sender set OK to MQTT. Unknown counts as public (fail closed).
 */
export function mayLogGroupText(params: {
  policy: OkToMqttPolicy;
  senderNodeNum: number;
  channelIsPublic: boolean | undefined;
  bitfield: number | undefined;
}): boolean {
  const { policy } = params;
  if (!policy.respect) {
    return true;
  }
  if (policy.ownNodes.has(formatMeshtasticNodeId(params.senderNodeNum))) {
    return true;
  }
  if (params.channelIsPublic === false) {
    return true;
  }
  return senderAllowsInternet(params.bitfield);
}
