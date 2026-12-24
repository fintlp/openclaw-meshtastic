import type { ChannelConfigUiHint } from "openclaw/plugin-sdk/core";

export const meshtasticChannelConfigUiHints = {
  "": {
    label: "Meshtastic",
    help: "Meshtastic mesh channel via official protobuf transports: HTTP API (80, or 443 with TLS), native TCP (4403, e.g. go-meshtastic-serial2tcp), or USB serial.",
  },
  transport: {
    label: "Meshtastic Transport",
    help: 'Connection mode: "http" (node HTTP API), "tcp" (protobuf stream, port 4403), or "serial" (local USB).',
  },
  host: {
    label: "Meshtastic Host",
    help: "Hostname or IP for http/tcp. Optional port suffix (host:80 or host:4403) is supported.",
  },
  port: {
    label: "Meshtastic Port",
    help: "Port for the selected transport (default 4403 for tcp, 80 for http, 443 for http with tls). Ignored when host includes a port.",
  },
  tls: {
    label: "Meshtastic TLS",
    help: "Use HTTPS for transport=http only (default false).",
  },
  serialPath: {
    label: "Meshtastic Serial Path",
    help: 'Device path for transport=serial (e.g. /dev/ttyUSB0 or /dev/cu.usbserial-0001).',
  },
  baudRate: {
    label: "Meshtastic Baud Rate",
    help: "Serial baud rate for transport=serial (default 115200).",
  },
  channels: {
    label: "Meshtastic Mesh Channels",
    help: "Mesh channel indices (0-7) to listen for broadcast messages.",
  },
  dmPolicy: {
    label: "Meshtastic DM Policy",
    help: 'Direct message access control ("pairing" recommended). "open" requires channels.meshtastic.allowFrom=["*"].',
  },
  groupPolicy: {
    label: "Meshtastic Group Policy",
    help: 'Broadcast channel access (default "disabled": channel traffic never triggers the agent). "allowlist" admits only the channels you list, NOT senders — pair it with groupAllowFrom or a per-group allowFrom and requireMention:true, or anyone on a public channel can trigger a session.',
  },
  groupTransmit: {
    label: "Meshtastic Group Transmit",
    help: "Default false: the send path refuses every channel/broadcast message (LoRa airtime rule). Set true to opt in to group transmission. The reserved broadcast address (4294967295 / ^all) is always refused.",
  },
  inboundTurnBudget: {
    label: "Meshtastic Inbound Turn Budget",
    help: "Caps admitted agent turns. Default on and derived from the airtime budget: perSender = sessionSendRateLimit.maxSends, perAccount = the effective sendRateLimit.maxSends, each over its own window (10 per sender and 26 per account per 10 minutes on LongFast by default). perSender, perAccount and windowMs can only make it tighter. Over budget, a message is dropped with one log line per sender and window: no agent turn, no reply, no airtime. Replays after a restart are not charged.",
  },
  groupMonitorMode: {
    label: "Meshtastic Group Monitor Mode",
    help: '"digest" (default) writes admitted channel messages to state/meshtastic-group-log.jsonl without waking an agent session. "session" routes each one to an agent session. Only applies when groupPolicy admits channel traffic (default "disabled").',
  },
  reportFooter: {
    label: "Meshtastic Report Footer",
    help: 'Default true. Station reports, the dashboard widget and station maps end with one small line, "Generated with openclaw-meshtastic v<version> for OpenClaw by fintlp", linking the GitHub repository. Set false to leave it out. The line holds no data about your mesh.',
  },
  groupLog: {
    label: "Meshtastic Group Log Limits",
    help: "Digest log limits. retentionHours (default 72) drops older entries; maxBytes (default 5242880, 5 MiB) drops the oldest entries when the file grows past it. The log keeps full message text on disk, readable by the gateway user only. reactions (default false) also records emoji reactions on monitored channels (who reacted, with what, to which message), at most 120 per hour; they never reach an agent session, an alert or the radio. respectOkToMqtt (default false) set to true logs a text on a default-key channel only when its sender set OK to MQTT; channels with your own key are always logged. ownNodes lists node ids that are then always logged, e.g. your own handhelds.",
  },
  groupAlerts: {
    label: "Meshtastic Keyword Alerts",
    help: "Default off. When enabled, a group text that was written to the group log and contains one of keywords (case-insensitive, whole words where the script has word boundaries, message text only) is also appended to state/meshtastic-group-alerts.jsonl. An OpenClaw automation can follow that file and forward hits to the owner's chat; the plugin itself sends nothing and starts no agent turn. channels limits it to some mesh channel indices. maxPerHour (default 6) caps alerts per rolling hour; held-back matches are counted on the next alert. Needs digest mode and a groupPolicy that admits channel traffic.",
  },
  radioAlerts: {
    label: "Meshtastic Radio Warnings",
    help: "Default off. When enabled, the plugin warns when the noise floor rises (noiseRiseDb, default 6, or noiseLimitDbm, default -95), reception drops (receptionDropPercent, default 50), a node in watchNodes is not heard for quietHours (default 24), or a battery is low. batteryLowPercent (default 20) covers the own radio and watched nodes. Each entry in watchNodes can set its own quietHours and batteryLowPercent (0 = no such warning for that node). Nodes that are not listed never cause a warning. Each warning is one line in state/meshtastic-radio-alerts.jsonl, which an OpenClaw automation can forward to the owner's chat; the plugin itself sends nothing, on air or elsewhere, and starts no agent turn. Noise and reception need stationHistoryDays of 14 or more. reminderDays (default 7, 0=never) repeats an open warning.",
  },
  sensorAlerts: {
    label: "Meshtastic Sensor Alerts",
    help: "Default off. When enabled, detection-sensor packets (DETECTION_SENSOR_APP) from the node ids in allowFrom become a note in the main agent session: no agent turn, no reply, nothing transmitted. There is no wildcard. minIntervalMs (default 300000, 5 minutes) allows at most one note per node in that window. Sensor packets are unverified; anyone with the channel key can send one.",
  },
  textChunkLimit: {
    label: "Meshtastic Text Chunk Limit",
    help: "Maximum characters per outbound mesh text message (default ~200). Long replies are split into chunks.",
  },
  chunkNumbering: {
    label: "Meshtastic Chunk Numbering",
    help: 'Default false. When true, multi-part replies start each part with "[n/N] " so the receiver can see missing or out-of-order parts. The prefix (6 bytes or more) counts against textChunkLimit, so a long reply can need one more packet. Single-part replies are never prefixed.',
  },
  sendRateLimit: {
    label: "Meshtastic Send Rate Limit",
    help: "Flood guard: caps outbound airtime packets per rolling window. DM default follows airtimeBudget: the full-size packets that fit in its share of the window (26 per 10 minutes on LongFast, fewer on slower presets), or 20 with airtimeBudget off. Group channels: 3. An explicit maxSends wins. Refuses with a retry hint when tripped. Set enabled:false to disable.",
  },
  airtimeBudget: {
    label: "Meshtastic Airtime Budget",
    help: "Charges every sent packet its real LoRa time on air, computed from the node's radio settings (LongFast until the node reports them), and refuses a message whole when the bot would exceed dutyCyclePercent of the rolling window. Default on, 9% of one hour (324 s): EU868 allows 10% for all node traffic, 1% stays free for relays, telemetry and ACKs. Charges persist across gateway restarts. Measured guards from the node's own telemetry (used while under 5 minutes old): nodeCeilingPercent (default 10) refuses when the node's measured TX share of the last hour (airUtilTx, all its traffic) would pass it; busyChannelPercent (default 25, the firmware's polite limit; 0 turns it off) refuses while channel utilization is at or above it. All three percentages accept up to 100 to loosen the limits (other regions, licensed operation): that is a security change, and the band rules are the operator's responsibility.",
  },
  sessionSendRateLimit: {
    label: "Per-Session Send Rate Limit",
    help: "Low-level flood guard per producing session (defaults: 10 DM packets and 2210 trimmed UTF-8 text bytes per 10 minutes; 3 group packets and 2210 bytes). Throws a typed retry error before device I/O; no global hooks or queue. Named accounts inherit the root and partial overrides deep-merge. 2026.10.5 adapter sends without a producing key are account-only; plugin auto-replies still use their route key. enabled:false affects only this layer.",
  },
  durability: {
    label: "Inbound Durability",
    help: "At-least-once inbound delivery across gateway restarts (default on, no setup). Admitted frames are logged locally before dispatch and replayed after a restart — updates and crashes no longer eat messages; a restart mid-turn can duplicate a reply. Pending bodies are blanked at terminal states. Disable only if you cannot accept a pending-body copy at rest (delete the .sqlite + sidecars when opting out).",
  },
  logInboundMessageContent: {
    label: "Log Inbound Message Content",
    help: "When true, Gateway logs include up to 80 characters of inbound mesh text. Default is false (metadata only: sender, target, message id, length).",
  },
  linkWatchdogSeconds: {
    label: "Link Watchdog (seconds)",
    help: "Rebuilds the connection when the radio sends no data for this many seconds although the socket is still open. Default 300, minimum 60, 0 turns it off. Uses the local heartbeat between gateway and radio; nothing is sent on air.",
  },
  dmIdentity: {
    label: "DM Sender Identity",
    help: "Who may DM the agent (2026.11.1 identity gate): known-keys (default) requires a PKI-verified DM from every number the keybook anchors; strict requires PKI verification from every DM; off restores 2026.10.35 behaviour (forged senders admitted — not recommended).",
  },
  nodeBookExpiryDays: {
    label: "Node Book Expiry (days)",
    help: "Nodes not heard for this many days are removed from the node book (default 30, 0=never, max 3650). The gateway's own node and nodes with an unknown last-heard time are kept. Key pins and their history are kept; a removed node comes back with its next packet.",
  },
  stationHistoryDays: {
    label: "Station History (days)",
    help: "Saves one line of numbers per hour, so you can ask how the mesh changed over time: stations heard, noise floor, channel load, received and damaged packets. Kept for this many days (default 0 = off, max 365) in ~/.openclaw/state/meshtastic-station-history.jsonl, mode 0600. No names, ids, keys, positions or message text, and nothing is sent on air.",
  },
  weakDmHold: {
    label: "Weak-Encryption DM Hold",
    help: "hold (default): a DM that did not arrive PKI-encrypted is not given to the agent. It is held for up to 36 h (kept in ~/.openclaw/state/meshtastic-held-dms.json, mode 0600), the owner is told in the main session without the text, and only /meshtastic_approve <code> from the owner on a non-mesh channel releases that one message (/meshtastic_deny discards it). The owner must be listed in commands.ownerAllowFrom (for example whatsapp:+43...). off: such DMs go to the agent as before.",
  },
  pairingIdentity: {
    label: "Pairing Identity",
    help: "Who may request a pairing code: verified (default) only from a PKI-verified DM — forged senders get no reply, no airtime, no request. any restores 2026.10.35 behaviour (pairing replies still capped at 3 per 10 minutes per account). Pre-2.5 firmware nodes cannot pair under verified.",
  },
  approvalIdentity: {
    label: "Approval Identity",
    help: "What a DM approval (allowFrom, pairing, mesh owner) is valid for: key (default) ties it to the node's key; when the gateway does not know the key of an approved node yet, the first DM is held and the owner accepts the key with /meshtastic_approve <code> from a non-mesh channel. number accepts any key for an approved node number, as before (not recommended).",
  },
  commandIdentity: {
    label: "Command Identity",
    help: "When mesh messages may run commands: verified (default) only from a PKI-verified DM with key continuity; policy restores 2026.10.35 behaviour (forged senders are command-capable — not recommended).",
  },
  pkiMismatch: {
    label: "PKI Mismatch Policy",
    help: "How a sender whose PKI provenance conflicts with the pinned keybook entry is admitted: drop (default) refuses it, unverified admits the message marked unverified (legacy escape hatch; with dmIdentity known-keys or strict a mismatch is dropped anyway). Mismatching senders are never admitted as pki-verified either way.",
  },
  pkiRepin: {
    label: "PKI Re-Pin (Key Rotation)",
    help: "Node ids whose stored key pins are cleared at channel start, so the node's next observed key re-pins (TOFU). Use only after a legitimate rotation (factory reset, replaced radio, re-imported private key) and remove the entry once the node verifies again — while listed, every restart re-opens first-seen.",
  },
  pkiManuallyVerified: {
    label: "PKI Manually Verified Keys",
    help: "Node ids to trust at the identity gate: a listed id and its DMs must be PKI-verified. Id form (a bare node id) trusts the first pinned key (TOFU) and requires continuity and the verified mark; the key-bound form !id=<base64 32-byte public key> is the only true out-of-band binding — use it for high-value contacts. These pins are never evicted when the key store fills.",
  },

} satisfies Record<string, ChannelConfigUiHint>;
