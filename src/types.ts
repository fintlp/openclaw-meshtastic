import type {
  BlockStreamingCoalesceConfig,
  DmConfig,
  DmPolicy,
  GroupPolicy,
  GroupToolPolicyConfig,
  MarkdownConfig,
  OpenClawConfig,
} from "openclaw/plugin-sdk/config-contracts";
import type { BaseProbeResult } from "openclaw/plugin-sdk/core";

export type MeshtasticGroupConfig = {
  requireMention?: boolean;
  tools?: GroupToolPolicyConfig;
  /** Additional sender-scoped denials, layered on (never replacing or widening) the group-wide tools baseline. */
  toolsBySender?: Record<string, { deny: string[] }>;
  skills?: string[];
  enabled?: boolean;
  allowFrom?: Array<string | number>;
  systemPrompt?: string;
};

import type { MeshtasticTransport } from "./transport.js";
import type { MeshtasticChannelInfo } from "./channel-info.js";

export type { MeshtasticTransport };

/**
 * Sender identity grade for an inbound message (issue #7, phase 1).
 *
 * - "pki-verified": the attached radio's firmware AEAD-decrypted this packet
 *   with the per-node public key its node DB pins for the sender number, and
 *   the plugin keybook has continuity for that key (first-seen pin or match).
 * - "psk-grade": channel-PSK or cleartext provenance — the sender number is a
 *   claim, not proof (anyone holding the channel PSK can forge it).
 * - "mismatch": PKI-marked provenance that conflicts with the pinned key (or
 *   carries no key material at all) — never treated as verified.
 * - "signed": a broadcast the attached radio (firmware 2.8+) reports as
 *   XEdDSA-signed (MeshPacket.xeddsa_signed), and the key the radio holds for
 *   the sender is the keybook pin (#90). Annotation only: the identity gate
 *   treats it exactly like psk-grade, and group traffic never carries command
 *   authority. A signature whose key conflicts with the pin stays psk-grade.
 *   It carries no keyFp and no firstContact: the radio does not report which
 *   key it verified with, so the label does not claim key continuity.
 *
 * Trust root: the grade certifies the ATTACHED RADIO'S claim about the
 * packet, not physical reality. A compromised gateway-side radio can assert
 * any of it. Key fingerprints, never full keys, appear in logs.
 */
export type MeshtasticSenderIdentity = {
  grade: "pki-verified" | "signed" | "psk-grade" | "mismatch";
  /** SHA-256 fingerprint prefix (12 hex chars) of the observed key, when known. */
  keyFp?: string;
  /**
   * True only when this key was just first observed (a brand-new pin). An
   * attacker can win a first-contact race, so consumers gating consequential
   * actions must require continuity (firstContact absent) — never parse
   * `detail` to distinguish the two.
   */
  firstContact?: boolean;
  /** Short machine-safe detail, e.g. "first-seen pin (TOFU)" or "key changed". */
  detail?: string;
  /**
   * Full SHA-256 hex digest of the authenticating key, when known (PKI
   * provenance). Never the key itself. Persisted with the annotation so a
   * replayed message can be revalidated against the CURRENT anchor: a
   * verification signed by a since-retired key is stale evidence.
   */
  keySha256?: string;
};

export type MeshtasticAccountConfig = {
  name?: string;
  enabled?: boolean;
  /** Connection mode: HTTP API, native TCP protobuf (port 4403), or USB serial. */
  transport?: MeshtasticTransport;
  host?: string;
  port?: number;
  tls?: boolean;
  /** Device path for transport=serial (e.g. /dev/ttyUSB0). */
  serialPath?: string;
  baudRate?: number;
  dmPolicy?: DmPolicy;
  allowFrom?: Array<string | number>;
  defaultTo?: string;
  groupPolicy?: GroupPolicy;
  groupAllowFrom?: Array<string | number>;
  /** Default false: the send path refuses every channel/broadcast target (LoRa airtime rule). Set true to opt in to group transmission. Independent of this flag: the reserved broadcast address (4294967295 / ^all) is always refused. */
  groupTransmit?: boolean;
  /** Cap on admitted agent turns. Default on, derived from the send limits (sessionSendRateLimit per sender, the effective sendRateLimit per account, which follows airtimeBudget); explicit values can only tighten it. */
  inboundTurnBudget?: {
    enabled?: boolean;
    perSender?: number;
    perAccount?: number;
    windowMs?: number;
  };
  /** Channel monitoring mode. "digest" (default) appends admitted channel messages to a JSONL log without waking sessions. "session" routes them to agent sessions. */
  groupMonitorMode?: "digest" | "session";
  /** Footer credit line on reports, the widget and maps (default true). */
  reportFooter?: boolean;
  /** Digest log limits (digest mode only). Defaults: 72 hours, 5 MiB per account file. */
  groupLog?: {
    /** Drop entries older than this many hours (default 72). */
    retentionHours?: number;
    /** Keep the file at most this many bytes by dropping the oldest entries (default 5242880). */
    maxBytes?: number;
    /** Also log emoji reactions on monitored channels (default false). */
    reactions?: boolean;
    /** On public-key channels, log a text only when its sender set OK to MQTT (default false). */
    respectOkToMqtt?: boolean;
    /** With respectOkToMqtt on: node ids that are always logged, e.g. your own handhelds. */
    ownNodes?: Array<string | number>;
  };
  /** Keyword alerts on monitored channels (default off): logged group texts that match a keyword go to the alert feed. */
  groupAlerts?: {
    enabled?: boolean;
    /** Words or phrases, matched case-insensitively in the message text only, as whole words where the script has word boundaries. */
    keywords?: string[];
    /** Mesh channel indices (0-7) to watch; empty or missing means every monitored channel. */
    channels?: number[];
    /** At most this many alerts per rolling hour (default 6); further matches are counted, not written. */
    maxPerHour?: number;
  };
  /** Warnings about the radio itself (default off): numbers go to a feed file, nothing is sent on air. */
  radioAlerts?: {
    enabled?: boolean;
    /** Warn when the noise floor is this many dB above its usual level (default 6, 0 = off). */
    noiseRiseDb?: number;
    /** Warn when the noise floor is at or above this level (default -95, 0 = off). */
    noiseLimitDbm?: number;
    /** Warn when this share of the usual reception is gone (default 50, 0 = off). */
    receptionDropPercent?: number;
    /** Battery level in percent at or below which a node or the own radio counts as low (default 20, 0 = off). */
    batteryLowPercent?: number;
    /** Warn when a watched node was not heard for this many hours (default 24). */
    quietHours?: number;
    /** The owner's own nodes to watch. The label is shown in warnings. */
    watchNodes?: Array<{
      id: string;
      label?: string;
      /** For this node instead of the value above; 0 = no such warning for it. */
      quietHours?: number;
      /** For this node instead of the value above; 0 = no such warning for it. */
      batteryLowPercent?: number;
    }>;
    /** Remind about an open warning after this many days (default 7, 0 = never). */
    reminderDays?: number;
  };
  /** Detection-sensor alerts (default off): DETECTION_SENSOR_APP packets from listed nodes become a note in the main agent session. */
  sensorAlerts?: {
    enabled?: boolean;
    /** Node ids whose sensor packets are passed on. Required; there is no wildcard. */
    allowFrom?: Array<string | number>;
    /** At most one note per node in this window (default 300000, 5 minutes). */
    minIntervalMs?: number;
  };
  groups?: Record<string, MeshtasticGroupConfig>;
  /** Mesh channel indices (0-7) to listen for broadcast messages. */
  channels?: number[];
  mentionPatterns?: string[];
  markdown?: MarkdownConfig;
  historyLimit?: number;
  dmHistoryLimit?: number;
  dms?: Record<string, DmConfig>;
  textChunkLimit?: number;
  /** Prefix multi-part replies with "[n/N] " so the receiver can spot missing or reordered parts. Default false. The prefix counts against textChunkLimit. */
  chunkNumbering?: boolean;
  /** Outbound flood guard: cap airtime packets per rolling window (defaults: DM packets derived from airtimeBudget, 26/10min on LongFast, or 20/10min with airtimeBudget off; 3/10min group). Refuses with a retry hint when tripped. Set enabled:false to disable. */
  sendRateLimit?: { enabled?: boolean; maxSends?: number; windowMs?: number; groupMaxSends?: number };
  /** Airtime budget: charges every sent packet its real LoRa time on air (from the node's radio settings) and caps the bot at dutyCyclePercent of a rolling window. Default on, 9% of one hour (EU868 allows 10% for all node traffic). Charges persist across restarts. With it on, sendRateLimit.maxSends defaults to the full-size packets that fit in its window. Two measured guards use the node's own telemetry (fresh within 5 minutes): nodeCeilingPercent (default 10) refuses when the node's measured TX share of the last hour (airUtilTx, all its traffic) would pass it; busyChannelPercent (default 25, the firmware's polite limit, 0 = off) refuses while channel utilization is at or above it. */
  airtimeBudget?: {
    enabled?: boolean;
    dutyCyclePercent?: number;
    windowMs?: number;
    nodeCeilingPercent?: number;
    busyChannelPercent?: number;
  };
  /** Low-level per-producing-session packet and trimmed UTF-8 byte budgets. Independent of the account guard. */
  sessionSendRateLimit?: { enabled?: boolean; maxSends?: number; maxBytes?: number; windowMs?: number; groupMaxSends?: number };
  /** Inbound durability (#8): at-least-once delivery across gateway restarts. Admitted frames are logged locally before dispatch and replayed after a restart. Default ON; set enabled:false to opt out (delete the .sqlite + sidecars when opting out). */
  durability?: {
    enabled?: boolean;
    retentionDays?: number;
    maxEvents?: number;
    pruneBatch?: number;
    maxReplayAgeMs?: number;
    maxDispatchAttempts?: number;
    leaseMs?: number;
    dbPath?: string;
  };
  /**
   * PKI key-mismatch policy (issue #7): how a sender whose PKI provenance
   * conflicts with the pinned keybook entry is admitted. "drop" (default since
   * 2026.11.1) refuses it at the identity gate; "unverified" admits the
   * message marked unverified. With dmIdentity "known-keys" or "strict" a
   * mismatch is dropped anyway; "unverified" then only changes unanchored
   * anomalies. Tier-3 actions must fail closed on a mismatch
   * regardless of this setting.
   */
  pkiMismatch?: "unverified" | "drop";
  /**
   * DM sender-identity gate (issue #33, ClawScan MCP07). "known-keys"
   * (default): a DM from a number the keybook anchors (pin OR eviction
   * tombstone) must be pki-verified. "strict": every DM must be pki-verified
   * (drops pre-2.5 firmware nodes). "off": 2026.10.35 behaviour — forged
   * channel-PSK senders are admitted; logged at start, not recommended.
   */
  dmIdentity?: "known-keys" | "strict" | "off";
  /**
   * Weak-encryption DM hold. "hold" (default): a DM that did not arrive
   * PKI-encrypted is not given to the agent. It is held for up to 36 h
   * (persisted, mode 0600),
   * the owner is told in the main session without the message text, and only
   * the owner's /meshtastic_approve <code> (from a non-mesh channel) releases
   * that one message. "off": such DMs go to the agent as before.
   */
  weakDmHold?: "hold" | "off";
  /** Nodes not heard for this many days leave the node book (default 30, 0 = never). Key pins are kept. */
  nodeBookExpiryDays?: number;
  /** Save one line of numbers per hour (stations heard, own radio) and keep it this many days (default 0 = off, max 365). */
  stationHistoryDays?: number;
  /**
   * Pairing challenge gate (issue #33, B1). "verified" (default): pairing
   * challenges are issued only to pki-verified DMs — forged channel-PSK
   * senders get no reply, no airtime and no pairing request, so a spray can
   * neither burn the shared send budget nor evict real requests. "any":
   * 2026.10.35 behaviour (challenge any admitted new sender), still capped
   * by the separate pairing-reply budget (3 per 10 minutes per account).
   */
  pairingIdentity?: "verified" | "any";
  /**
   * What a DM approval is valid for (issue #35). "key" (default): the node
   * number with one key; a DM under a key the owner has not accepted is held.
   * "number": the node number alone, as before; logged at start, not
   * recommended.
   */
  approvalIdentity?: "key" | "number";
  /**
   * Command authority over the mesh (issue #33). "verified" (default):
   * commands run only from a pki-verified DM with key continuity; everything
   * else reaches the agent as plain text (CommandInterpretationSuppressed).
   * "policy": 2026.10.35 behaviour — forged senders are command-capable;
   * logged at start, not recommended.
   */
  commandIdentity?: "verified" | "policy";
  /**
   * Operator re-pin list (key rotation remediation, issue #7): node ids whose
   * stored key pins are cleared at channel start, so the node's next observed
   * key re-pins (TOFU). Use ONLY after a legitimate rotation (factory reset,
   * replaced radio, re-imported private key); remove the entry once the node
   * verifies again — while listed, every restart re-opens first-seen.
   */
  pkiRepin?: string[];
  /**
   * Operator manual-verification list (issue #7, enforced at the identity
   * gate since 2026.11.1 / issue #33): entries are a node id or the key-bound
   * form "!id=<base64 32-byte public key>" (read the key off the Meshtastic
   * app — never a 12-hex fingerprint; 48 bits can be ground). A listed id and
   * its DMs must be pki-verified; the id-only form trusts the first pinned
   * key (TOFU) and also requires continuity and the verified mark, while the
   * key-bound form is the only true out-of-band binding (byte-exact pin
   * match) — use it for high-value contacts. These pins are never evicted.
   */
  pkiManuallyVerified?: string[];
  /** When true, inbound info logs include up to 80 characters of message text (default: metadata only). */
  logInboundMessageContent?: boolean;
  /**
   * Seconds without any data from the radio before the connection is rebuilt
   * (default 300, 0 = off, minimum 60). Uses the existing local heartbeat;
   * nothing is sent on air.
   */
  linkWatchdogSeconds?: number;
  /** Host delivery settings (the channel schema's `streaming` object). */
  streaming?: {
    chunkMode?: "length" | "newline";
    block?: { enabled?: boolean; coalesce?: BlockStreamingCoalesceConfig };
  };
  responsePrefix?: string;
};

type MeshtasticConfig = MeshtasticAccountConfig & {
  accounts?: Record<string, MeshtasticAccountConfig>;
  defaultAccount?: string;
};

export type CoreConfig = OpenClawConfig & {
  channels?: OpenClawConfig["channels"] & {
    meshtastic?: MeshtasticConfig;
  };
};

export type MeshtasticInboundMessage = {
  messageId: string;
  /** Conversation peer: node id for DMs, channel:N for groups. */
  target: string;
  senderNodeNum: number;
  senderId: string;
  /** Structured sender-identity annotation (issue #7). Rides the message object — never concatenated into text — and survives durability persistence. */
  senderIdentity?: MeshtasticSenderIdentity;
  text: string;
  timestamp: number;
  isGroup: boolean;
  meshChannel: number;
  /** Group messages only: whether the channel key is publicly known (#83). Absent when the node has not reported the channel yet. */
  channelKey?: "public" | "private";
  replyToId?: string;
  /** Set for a tapback (emoji reaction): delivered to the session as a system event, never as an agent turn. */
  reaction?: {
    emoji: string;
    /** Packet id of the message the reaction points at. */
    replyId?: number;
  };
};

export type MeshtasticProbe = BaseProbeResult<string> & {
  transport: MeshtasticTransport;
  host: string;
  port: number;
  tls: boolean;
  serialPath?: string;
  latencyMs?: number;
  /**
   * Channels the live node reported, with their encryption mode (#90:
   * "aes-ccm" when ChannelSettings.use_aead is set). Only on a probe answered
   * from the running channel's connection.
   */
  meshChannels?: MeshtasticChannelInfo[];
};

export type { MeshtasticConfig };
