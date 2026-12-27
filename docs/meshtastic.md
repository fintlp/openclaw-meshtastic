---
summary: "Meshtastic mesh channel via official protobuf transports"
read_when:
  - You want OpenClaw on a Meshtastic LoRa mesh network
  - You are configuring HTTP, TCP, or serial access to a Meshtastic node
title: "Meshtastic"
---

**Status:** External plugin, published on ClawHub as `@fintlp/openclaw-meshtastic`.

Meshtastic is a LoRa mesh networking platform. This plugin connects OpenClaw using the
official Meshtastic JavaScript stack (`@meshtastic/core` + transports), which speaks the
same **protobuf** protocol as the Python CLI and Android app, not a custom wire format.

## Install

### From ClawHub

```bash
openclaw plugins install clawhub:@fintlp/openclaw-meshtastic
```

Use the full `clawhub:@fintlp/...` spec. The bare name `openclaw-meshtastic` can resolve to the dormant upstream package on npm (last release 2026.5.30) instead of this maintained fork.

### From git checkout (development)

```bash
git clone https://github.com/fintlp/openclaw-meshtastic.git
openclaw plugins install --link /path/to/openclaw-meshtastic
```

Add the plugin path to your config:

```json5
{
  plugins: {
    allow: ["meshtastic"],
    load: {
      paths: ["/path/to/openclaw-meshtastic"],
    },
    entries: {
      meshtastic: { enabled: true },
    },
  },
}
```

Restart the Gateway after installing or enabling plugins.

## GPL dependency note

This plugin depends on `@meshtastic/core`, the official transport packages and
`@meshtastic/protobufs`, which are **GPL-3.0**. They are installed as separate npm
packages and not bundled into the plugin's build. See the README section "License" for
the full list and what to check before redistribution.

## Privacy and logging

Meshtastic DMs and channel traffic may contain sensitive information. The plugin writes
inbound **info** logs without message text by default (sender, target, message id, length).

Enable plaintext excerpts only when you need short-lived debugging and trust log access:

```json5
{
  channels: {
    meshtastic: {
      logInboundMessageContent: true,
    },
  },
}
```

## Transport modes

| `transport` | Package | Typical use |
| ----------- | ------- | ----------- |
| `tcp` (default) | `@meshtastic/transport-node` | Native protobuf TCP on port **4403** (firmware Wi‑Fi, or [go-meshtastic-serial2tcp](https://github.com/skrashevich/go-meshtastic-serial2tcp)) |
| `http` | `@meshtastic/transport-http` | Node firmware web server API on port **80** (HTTPS 443, self-signed). Receiving tested on a live node, see below |
| `serial` | `@meshtastic/transport-node-serial` | USB serial on the Gateway host (`/dev/ttyUSB0`, etc.) |

All modes use `@meshtastic/core` `MeshDevice` with the shared Meshtastic protobuf definitions.

### HTTP (`transport: "http"`)

ESP32 nodes with WiFi serve the API on port **80** (and HTTPS on 443 with a self-signed certificate the gateway does not trust). The firmware does not start the web server when the display mode is COLOR or the build excludes it. Linux `meshtasticd` serves HTTPS on 9443 by default. Packets arrive decrypted by the node. The web server has no login, so the network advice in the README section "Network exposure" applies to it too.

Direct messages are checked as on TCP: the plugin reads the PKI proof that the node attaches to each packet. Up to 2026.12.15 it did not do so over HTTP, and every DM was dropped or held. After a connect the node first sends its station list, one message per request: with 250 stations this took about a minute, and messages that arrive in that time show up late.

```json5
{
  channels: {
    meshtastic: {
      enabled: true,
      transport: "http",
      host: "192.168.1.10",
      port: 80,
      tls: false,
    },
  },
}
```

### TCP (`transport: "tcp"`)

Use when the radio exposes Meshtastic's **native TCP protobuf** endpoint (port **4403**),
including bridges such as [go-meshtastic-serial2tcp](https://github.com/skrashevich/go-meshtastic-serial2tcp)
that forward a USB serial device to TCP.

The node decrypts packets before they reach the plugin (see [Encryption](#encryption)).

```json5
{
  channels: {
    meshtastic: {
      enabled: true,
      transport: "tcp",
      host: "192.168.1.20",
      port: 4403,
    },
  },
}
```

### Serial (`transport: "serial"`)

Connect the Gateway machine directly to the radio over USB serial.
The node decrypts packets before they reach the plugin.

```json5
{
  channels: {
    meshtastic: {
      enabled: true,
      transport: "serial",
      serialPath: "/dev/ttyUSB0",
      baudRate: 115200,
    },
  },
}
```

## Encryption

The Meshtastic node does all decryption, on every transport: TCP, HTTP and serial use the
same node API. The node decrypts its own channels with their PSKs and PKI direct messages
with its private key, and hands the plugin decoded packets. The plugin keeps no channel keys
and never decrypts mesh traffic itself.

A packet that still arrives encrypted belongs to a channel the node does not carry (no
channel hash matched, or the hash matched but decoding failed), or is a DM the node could not
decrypt. The plugin drops it. The first drop per connection is logged at gateway level, later
ones at debug level. Up to 2026.12.3 the plugin tried to decrypt such packets with a key picked
by the channel hash and passed the result on as a channel message (issue #89).

Transparent mode (`lora.transparent_mode`, firmware 2.8.3) is not supported. In that mode the
node does no decryption or routing and passes every packet through still encrypted, so the
plugin drops all traffic.

AES-CCM channels (`ChannelSettings.use_aead`, firmware 2.8, experimental upstream) add a
12-byte authentication tag to every packet. The plugin shows each channel's mode (`none`,
`aes-ctr` or `aes-ccm`) in the `node channels:` gateway log line at connect, in the account
status as `meshChannels`, and in the channel directory names. The tag proves the sender holds
the channel key, not which node sent the packet, so the sender grade stays `psk-grade`.

A primary channel without a name of its own keeps an empty `name` in `meshChannels`. Its
`presetName` holds what the apps show instead, for example `LongFast`, or `Custom` when the node
uses no preset. It is for display only.

### Outbound DMs (PKI only)

Every DM part is sent as a MeshPacket with `pki_encrypted` set and, when the plugin knows
the recipient's key, `public_key` set to it. The key comes from a key-bound
`pkiManuallyVerified` entry first, then the keybook pin, then the full key of an eviction
tombstone. With no anchor, `public_key` stays empty and the radio uses the key in its own
node DB. The radio refuses rather than falling back to the channel key:

- no key for the recipient: `Routing_Error.PKI_FAILED` (firmware 2.5 to 2.7.18) or
  `PKI_SEND_FAIL_PUBLIC_KEY` (2.7.19 and newer);
- its key differs from the bound key: `PKI_FAILED`.

A refused DM fails the send with a clear error (the agent sees it) and one gateway log line
with the node id and the key fingerprint, never the text or the full key. Nothing goes out
under the channel key. DMs to nodes on firmware before 2.5 (they have no key) and to nodes
the gateway radio has not heard a NodeInfo from therefore fail. A gateway radio on firmware
before 2.5 does not know the PKI fields and would use the channel key, so the plugin refuses
all DMs on such a radio before sending and before any send budget is charged. Only the
attached radio's own DeviceMetadata sets that version; metadata replies from other nodes are
ignored. The check fails closed: if the radio has not reported its firmware version, a DM
waits up to 15 seconds for it and is then refused with an error that says the version is
unknown; nothing is sent. The gateway log names the radio's firmware once per connection.
Channel sends are unchanged. Which versions to run and why: README, "Versions to run, and why".

### Sender identity (trust model)

AES-CTR decrypts; it does **not** authenticate. Since firmware 2.5, per-node PKI direct
messages add a second mechanism: the radio AEAD-decrypts them with the sender key pinned
in its own node DB and stamps the packet `pki_encrypted` plus the sender's public key.
Every inbound message is annotated with a structured **sender-identity grade** (channel
context next to the sender id, never part of the message text):

- **`psk-grade`**: channel-PSK or cleartext provenance. The `from` number is a claim,
  not proof: any holder of the channel PSK can forge any sender number, and on the
  factory-default PSK (`AQ==`) channel anyone in range can. Convenience-grade, always.
- **`pki-verified`**: the radio AEAD-decrypted the packet with the pinned per-node key,
  and the plugin keybook has continuity for that key (first-seen pin, every later
  sighting must match). Trust root: this certifies the *attached radio's claim*, a
  compromised gateway-side radio can assert it undetectably. It inherits the TOFU
  windows (first-contact race, radio-side eviction re-learn, the weak crc32 number
  binding on firmware 2.8+). See the README section "Sender identity" for the full
  limits before relying on this grade.
- **`signed`**: a broadcast the attached radio (firmware 2.8+) reports as XEdDSA-signed
  (`MeshPacket.xeddsa_signed`), where the key the radio's node database holds for the sender (learned only from the
  connect replay and PKI packets, never from mesh adverts) is the
  keybook pin. Same trust root and TOFU limits as `pki-verified`. Annotation only: the
  identity gate gives it exactly the rights of `psk-grade`, and group traffic never carries
  command authority. A signature whose key conflicts with the pin stays `psk-grade`, with a
  detail saying why. DMs never get this grade. No key fingerprint
  and no `firstContact` are attached, because the radio does not report which key it
  verified with; the label does not claim key continuity.
- **`mismatch`**: the PKI provenance conflicts with the pinned key (or has no key
  material): never admitted as verified. Refused by default since 2026.11.1 (`pkiMismatch: "drop"`,
  at the identity gate); `"unverified"` admits it marked and only takes effect with
  `dmIdentity: "off"`. Surfaced via the annotation, a distinct Gateway log line,
  and a keybook mismatch record. Tier-3-class actions must fail closed on mismatch.

Keys are learned from NodeInfo adverts (`User.public_key`) and from PKI packet
provenance, and pinned first-seen in the keybook (see [Node book](#node-book)). A
legitimate rotation is remediated explicitly via `pkiRepin`: a rotated node otherwise
stays `mismatch` forever and never auto-heals. Packets that arrive still encrypted
are dropped with a distinct log line (the plugin never decrypts); in-plugin PKI decryption
is phase 2, tracked as issue #7.

- **Allowlists are policy, not identity.** `dmPolicy` / `groupAllowFrom` gate which
  sender numbers may reach the agent; a forged sender number inherits whatever was
  allowed. High-impact actions (locks, alarms, purchases) should always require
  out-of-band confirmation regardless of how trusted the sender appears:
  `pki-verified` raises the bar, it does not remove it.
- **Blast radius is the real perimeter:** a dedicated, least-privilege mesh agent,
  `groupTransmit: false` (default), and receive-only channel defaults bound what a
  forged message can achieve.


### Approvals and node keys

An approval (`allowFrom`, pairing, a mesh entry in `commands.ownerAllowFrom`) is valid for one key of the node (`approvalIdentity: "key"`, the default). Nodes whose key the gateway already knew before the update or before the approval need no step. For any other approved node the first PKI DM is held and the owner gets its full public key in the main session. Compare it with the key the node shows in the Meshtastic app, then use the commands of the next section: approving accepts the key and releases the message.

A node that is upgraded to firmware 2.8 gets a new node id and keeps its key. Its DMs are then accepted under the approval of the old id, and the owner gets one notice. Replace the old id in the configuration afterwards; owner rights and send targets do not move by themselves. See the README section "Sender identity".

| Log line | Meaning | What to do |
|---|---|---|
| `approved node(s) without a confirmed key: !...` | At start: these nodes are approved, but no key is accepted yet | Nothing until they write; or add `!id=<base64 key>` to `pkiManuallyVerified` |
| `approval of !... tied to key fp=... (start, upgrade, pairing or owner)` | The approval now has a key, and where it came from | Check the fingerprint if you are in doubt |
| `held DM with an unconfirmed key from !...` | The owner has to accept the key | Compare the key, then `/meshtastic_approve <code>` or `/meshtastic_deny <code>` |
| `reason=approval-key-mismatch` | The DM came under another key than the approved one | Treat it as another node. After a confirmed key change use `pkiRepin`, then accept the new key |

### Held weak-encryption DMs

With `weakDmHold: "hold"` (the default) a DM that did not arrive PKI-encrypted is held instead of reaching the agent, and the owner is told in the main session with the node id and a code. The message text and node name never go into that notice.

- `/meshtastic_approve <code>` releases that one message. It then passes the identity gate, the access policy and the turn budget again.
- `/meshtastic_deny <code>` discards it.
- Either command without a code lists what is held.

The commands accept only an owner on a non-mesh channel, taken from `commands.ownerAllowFrom` (`channel:id` entries such as `whatsapp:+15555550123`). If you are not listed yet, the command reply names the entry to add. Check the list before you change it, because `config set` replaces it:

```bash
openclaw config get commands.ownerAllowFrom
openclaw config set commands.ownerAllowFrom '["whatsapp:+15555550123"]'
openclaw gateway restart
```

Held DMs live in `~/.openclaw/state/meshtastic-held-dms.json` (mode 0600) for at most 36 hours, or `groupLog.retentionHours` if that is shorter. The file contains untrusted mesh text. It survives restarts, an entry leaves it when approved, denied or expired, and the file is deleted when empty. Limits: 3 held DMs per sender, 10 per account.

## Environment variables (default account)

| Variable | Description |
| -------- | ----------- |
| `MESHTASTIC_TRANSPORT` | `http`, `tcp`, or `serial` |
| `MESHTASTIC_HOST` | Host for http/tcp (`host:port` suffix allowed) |
| `MESHTASTIC_PORT` | Override port |
| `MESHTASTIC_TLS` | `true` for HTTPS (http only) |
| `MESHTASTIC_SERIAL` | Serial device path (`transport=serial`) |

## Multi-agent setup

You can route Meshtastic messages to a dedicated agent with a different model, workspace,
or personality. This is useful for running a lightweight or task-specific agent on mesh
traffic while keeping the primary agent on Telegram/Discord/etc.

```json5
{
  agents: {
    list: [
      { id: "main", workspace: "~/.openclaw/workspace" },
      {
        id: "meshtastic",
        workspace: "~/.openclaw/workspace-meshtastic",
        model: { primary: "openrouter/deepseek/deepseek-v4-flash" },
        tools: { profile: "minimal" },
      },
    ],
  },
  bindings: [
    { agentId: "main", match: { channel: "telegram", accountId: "default" } },
    { agentId: "meshtastic", match: { channel: "meshtastic", accountId: "default" } },
  ],
}
```

Without a binding, Meshtastic traffic is handled by the default agent.

## Target grammar

| Target               | Send behavior               | Chat type |
| -------------------- | --------------------------- | --------- |
| `!12345678`          | DM to node id               | direct    |
| `node:305419896`     | DM by decimal node number   | direct    |
| `channel:0` / `ch:0` | Broadcast on mesh channel 0 | group     |
| `broadcast`          | Alias for primary channel   | group     |

OpenClaw `to` values and session ids use the same grammar with an optional `meshtastic:` prefix.

## Access control

### DM policies

- **pairing** (default): unknown senders receive a pairing code
- **allowlist**: only node ids in `allowFrom` can DM the bot
- **open**: any sender can DM (requires `allowFrom: ["*"]`)
- **disabled**: DMs are dropped

Allowlist entries accept `!hex` node ids or decimal `node:` / numeric forms.

### Group / broadcast policy

- **disabled** (default): broadcast messages are dropped, channel traffic never triggers the agent
- **allowlist**: only channels listed in `channels` / `groups` keys receive inbound broadcast traffic, AND only senders named in `groupAllowFrom` (or a per-group `allowFrom`) can trigger the agent. A listed channel with no sender list admits nobody (fail-closed since 2026.10.27); `requireMention: true` narrows it further
- **open**: all configured mesh channels are accepted (mention rules may still apply)

Admitted channel messages are then handled by `groupMonitorMode`:

- **digest** (default): appended to `~/.openclaw/state/meshtastic-group-log.jsonl`, no agent session is woken. Retention 72 hours and at most 5 MiB by default (`groupLog.retentionHours`, `groupLog.maxBytes`). Optionally, only senders who set OK to MQTT are logged on default-key channels (`groupLog.respectOkToMqtt`, default off; `groupLog.ownNodes`). See [GROUP-LOG.md](GROUP-LOG.md).
- **session**: each admitted message is routed to an agent session. The per-group `tools`, `toolsBySender`, `systemPrompt`, `skills` and `groupScope` rules below apply to session mode.

Example group config:

```json5
{
  channels: {
    meshtastic: {
      groupPolicy: "allowlist",
      channels: [3],
      groups: {
        "channel:3": {
          requireMention: true,
          tools: { deny: ["write"] },
          toolsBySender: {
            "id:!aabbccdd": { deny: ["exec"] },
          },
        },
      },
      allowFrom: ["!aabbccdd"],
      groupAllowFrom: ["!aabbccdd"],   // required: allowlist gates channels, not senders
    },
  },
}
```

**Group inheritance.** A single named account (at most one entry under `accounts`) with an explicit `groups: {}` inherits root `channels.meshtastic.groups` (the host's empty-map inheritance rule). Admission, `requireMention`, `allowFrom`, `enabled`, tool policy, `systemPrompt` and `skills` then all come from the root groups. With more than one named account nothing is inherited, and an account's own non-empty `groups` map always wins over root. These are the same semantics as openclaw-meshcore after #77.

`groups.<id>.tools` is the group-wide baseline. `groups.<id>.toolsBySender` adds sender-scoped **denials only**; it cannot replace or widen that baseline with sender grants. Exact-group and wildcard-group (`groups.*`) sender maps both apply, and each map's `*` denials remain a floor alongside a matching node rule. Keys accept `*`, `id:!aabbccdd`, and `channel:meshtastic:!aabbccdd`; migrate bare `!aabbccdd` keys to the `id:` form. Move allowlists to `groups.<id>.tools.allow` or a dedicated agent. If sender id is unavailable, all configured sender denials apply conservatively.

Meshtastic group sender numbers are claims under the shared-PSK trust model. Keep security-critical restrictions in group-wide `tools` or a dedicated least-privilege agent rather than relying only on a per-sender entry.

A group with either policy surface must use `groupScope: "per-group"`. OpenClaw's `main` group scope removes the group id needed to resolve these restrictions, so Meshtastic refuses a protected main-scoped turn before storage or dispatch and logs the required setting. Set `session.groupScope: "per-group"` globally or in the effective binding's `session` override. A protected queued replay is dead-lettered as `group-scope-main`; unprotected groups can still use `main`.

With the default `commandIdentity: "verified"`, command-shaped group text cannot bypass `requireMention` after the identity gate has stripped command rights. An unmentioned recognized command is dropped; a genuinely mentioned message dispatches as plain text with command interpretation suppressed. Verified, continuity-checked DMs keep their command behavior. The explicit `commandIdentity: "policy"` compatibility mode retains the legacy command path.

## Reply-to

Inbound mesh text messages expose `packet.id`. Outbound replies can pass `replyId` to
`sendText` so clients show threaded replies when supported.

## Tapbacks (emoji reactions)

A tapback is a text packet with the emoji flag set and a reply id that names the message it reacts to. @meshtastic/core drops the flag before its typed text event, so the plugin reads it from the raw packet. A tapback never starts an agent turn and never sends anything.

Instead, the agent sees it as a note on its next turn, through the host's system events (the same mechanism Telegram reactions use):

```
Meshtastic reaction: 👍 from !1234abcd on msg 3141592653. A reaction, not a message: no reply is expected.
```

Rules:

- Same identity gate and access checks as a message. A reaction from a sender who is not admitted (unpaired, not on the allowlist, dropped by group policy) is dropped. It never triggers a pairing challenge.
- DMs: every admitted reaction is passed on.
- Groups in `digest` mode (the default): never passed on to an agent. With `groupLog.reactions` on, they are written to the group log.
- Groups in `session` mode: only reactions to the agent's own messages are passed on (the host's "own" mode). The plugin remembers the last 500 packet ids it sent per account; that cache is lost on restart.
- Only a short, pure-emoji payload counts (at most 32 bytes). A packet with the emoji flag but text in the payload is dropped as malformed, and its content is not logged.
- One gateway log line per reaction, metadata only, for example `meshtastic: reaction from !1234abcd on packet 3141592653 queued for the session (no agent turn)`.

The agent does not send tapbacks yet.

## Outbound chunking

Mesh text frames are byte-limited on the radio: the Data payload is at most 233 bytes
and encrypted DMs lose 12 more to PKC overhead, so **221 bytes** is the hard cap per
part: oversized parts are refused by the firmware (`Routing_Error.TOO_LARGE`), not
truncated. The plugin splits long agent replies itself, to a UTF-8 **byte** budget
(`textChunkLimit`, default 200 bytes; a configured value above 221 is clamped to 221
with a one-time log note: the schema range 40..500 still validates existing configs).
The OpenClaw host does not pre-chunk Meshtastic replies, so the split covers the whole
reply. Whitespace boundaries are preferred; hard splits (no-space scripts) happen only at
grapheme cluster boundaries, so combined characters (emoji sequences, flags, niqqud,
tashkeel, decomposed accents) never break across parts. A radio refusal of a part
fails the send visibly instead of reporting success.

With `chunkNumbering: true`, each part of a multi-part reply starts with `[n/N] `
(for example `[2/3] `), so readers can spot missing or reordered parts. The prefix
counts against `textChunkLimit` (6 bytes up to 9 parts, 8 bytes from 10 parts), and a
reply that fits in one part is never prefixed. Off by default to save airtime.

## Probe and status

`openclaw channels status --probe` checks reachability for the configured transport:

- **http**: `/api/v1/toradio` OPTIONS + short `@meshtastic/transport-http` connect
- **tcp**: `@meshtastic/transport-node` connect to `host:4403`
- **serial**: `@meshtastic/transport-node-serial` open on `serialPath`

## Node book

The plugin keeps a list of every node the radio knows and writes it to
`~/.openclaw/state/meshtastic-nodes.json` (named accounts:
`meshtastic-nodes.<accountId>.json`). It is passive and costs no airtime:

- On every connect the radio replays its node database; each entry brings
  names, role, hardware, last known position and the radio's own
  "last heard" time. So the file is complete shortly after the first connect,
  not only once nodes happen to send new positions.
- Between connects, live traffic keeps it current: any packet from a node
  updates `lastHeard`, SNR and hop count; position and user packets update
  position and names.
- Nodes not heard for `nodeBookExpiryDays` (default 30) are removed when the
  file is next written. The gateway's own node and nodes whose last-heard time
  is unknown (or comes from a radio without a clock) stay. Key pins live in
  their own store and are not removed, so identity continuity is unchanged. A
  removed node comes back with its next packet. The book also keeps at most
  500 nodes; past that the least recently heard one makes room.

Writes are throttled to one per minute and flushed when the channel stops.
The list is capped at 500 nodes (least recently heard dropped first, never
your own node). Nothing else in the plugin reads it; it exists for your agent.

```json
{
  "version": 1,
  "generatedAt": "2026-10-27T18:00:00.000Z",
  "accountId": "default",
  "selfId": "!a1b2c3d4",
  "totalNodes": 2,
  "withPosition": 2,
  "nodes": [
    { "id": "!a1b2c3d4", "num": 2712847316, "name": "Home Gateway", "shortName": "HOME",
      "role": "client", "hwModel": "heltec_v3", "self": true,
      "lat": 51.50073, "lon": -0.12463, "lastHeard": 1793120000, "viaMqtt": false },
    { "id": "!0badcafe", "num": 195939070, "name": "Hilltop Router", "shortName": "HILL",
      "role": "router", "hwModel": "rak4631", "self": false,
      "lat": 51.47790, "lon": -0.00150, "precisionBits": 13,
      "lastHeard": 1793118200, "snr": 6.25, "hopsAway": 1, "viaMqtt": false }
  ]
}
```

Fields worth knowing:

- `lastHeard`: epoch seconds, `0` when unknown. It only ever comes from the
  radio's own node database or from a live packet, never from the time a
  replayed record arrived, so it says when the node was really last heard.
- `lat` / `lon`: decimal degrees, present only when the node shares a
  position. `precisionBits` below 32 means the channel deliberately coarsened
  it (from tens of metres at 19 bits to about 3 km at 13 and over 20 km at
  10): treat it as an area, not a point.
- `viaMqtt: true`: heard through an MQTT bridge, not over the air.
- `deviceMetrics`: the node's last reported battery (`batteryLevel` in
  percent, 101 = external power), `voltage`, `channelUtilization`,
  `airUtilTx`, `uptimeSeconds`. From the radio's node database on connect
  (no time) or from live device telemetry, then with `at` (epoch seconds of
  receipt). A live sample is never replaced by the older stored one.
  Telemetry from other nodes is unverified input: anyone with the channel key
  can send it under any node number. Out-of-range values are dropped.
- `environment`: the last reading of a weather sensor on the node:
  `temperature` (°C), `relativeHumidity` (percent), `barometricPressure` (hPa
  at the height of the sensor) and `at`. Only what the node sends by itself,
  unverified like the device metrics. Out-of-range values are dropped.
- `localStats` (own node only): the firmware's local counters, which it sends
  to the connected client about every 15 minutes: packets sent, received,
  received with errors, relayed, relay cancelled, dropped and duplicates,
  nodes online and total, noise floor (dBm), channel and airtime use, uptime,
  and `at`. Accepted only from the gateway's own radio. Counters restart at 0
  when the radio reboots.
- `gps` (own node only): `mode` is its GPS setting (`on`, `off`, `none` for a
  radio without GPS, `fixed` for a position entered by hand). `satellites`,
  `pdop`, `speedKmh`, `courseDeg` and `at` come from the last position that the
  radio sent to the mesh, because it tells them only there. The plugin does not
  ask for one, so nothing goes on air for it.
- `role` / `hwModel`: lower-case enum names. Hardware newer than the bundled
  Meshtastic library shows as `model_<n>` (the Heltec V4 does with
  @meshtastic/core 2.6.7), an unknown role as `role_<n>`.

- `publicKey` / `keyFirstSeenAt` / `keyManuallyVerified`: the node's pinned
  X25519 public key (base64) from the keybook (see below), when known, and
  whether the operator confirmed it out-of-band.

### Key book (sender-key pins)

Alongside the node book, the plugin keeps a **key book** at
`~/.openclaw/state/meshtastic-keys.json` (named accounts:
`meshtastic-keys.<accountId>.json`, mode `0600`): the per-node public-key
pins behind the [sender-identity grades](#sender-identity-trust-model).

- Pins are learned first-seen from NodeInfo adverts (`User.public_key`) and
  from the key provenance the firmware stamps on decrypted PKI packets.
  First-seen wins: a later different key under the same node number is never
  adopted: it produces a `mismatch` (agent-visible annotation, distinct
  Gateway log line, bounded in-memory mismatch record).
- The store survives gateway restarts and radio-side node-DB evictions (the
  radio re-TOFUs on eviction; this store does not). It is capped at 2000
  pins; at the cap the least-recently-seen pin is evicted with a log line and
  a **tombstone** remembers which key it held. Because a full store is
  reachable over the air, the tombstone is the security property that
  matters: if the same key returns, continuity is restored; if a *different*
  key appears under that number, the node grades `mismatch`: a fresh
  first-seen pin is granted after an eviction while the tombstone is
  retained (the tombstone store is bounded, so a very patient flood can age a
  tombstone out; the fresh pin that follows still carries `firstContact`, so
  gating consumers can refuse continuity). Manually verified pins are never
  evicted while any evictable pin exists; if the store is saturated entirely
  with verified pins, new keys are not pinned (logged) and grade as first
  contact: verified anchors are never dropped. `pkiManuallyVerified` is
  therefore your defense against pin-flood eviction for high-value contacts.
- **Rotation remediation:** list the node in `channels.meshtastic.pkiRepin`
  and restart/reload the channel to clear its pin (logged); the next
  observed key re-pins. The action is idempotent: after the pin has been
  re-learned, further restarts do not clear it again (a persisted re-pin
  marker skips the node). Remove the entry when you are done; removing it
  also clears the marker, so a later re-addition re-arms a second rotation.
  `pkiManuallyVerified` marks pinned keys you have confirmed out-of-band;
  those pins are exempt from eviction.

**Privacy.** The file holds other people's positions (written with mode
0600). Keep it out of shared folders, and do not let mesh DM sessions read it
for strangers (see "Multi-agent setup" for a restricted mesh agent).

### Recipe: node map on demand

Ask your agent "show me the mesh" on WhatsApp or Telegram and get back a map
of all positioned nodes. The default is offline: the bundled operate skill
ships `station-map.py` (Python standard library only), which reads the node
book and writes one static HTML file to `<state dir>/reports/meshtastic-map.html`
(mode 0600): the gateway in the centre (its GPS position, or a centre you
saved with `--set-center LAT,LON` if it reports none), north up, distance rings and bearings,
colour by last heard, a triangle for reduced position precision, far stations
on the edge ring, and a table sorted by distance. No map tiles, no scripts, no
network; the agent sends a screenshot (PNG) or PDF of it, since OpenClaw does
not send `.html` files as chat attachments. Nothing leaves the
machine except what the agent sends to the owner.

Options, sample images and the live dashboard and station report: [DASHBOARDS.md](DASHBOARDS.md).

For an interactive web map, the agent can instead build a link whose map is
drawn by [geojson.io](https://geojson.io) in the browser:

1. Read `meshtastic-nodes.json` for the account.
2. Keep nodes that have `lat` and `lon`.
3. The node with `self: true` is the gateway.
4. Mark nodes with `lastHeard` older than 7 days (or `0`) as stale, nodes with
   `precisionBits` below 32 as approximate, and `viaMqtt: true` as "via MQTT".
5. Build a GeoJSON `FeatureCollection` of `Point` features with coordinates
   `[lon, lat]` (longitude first). Properties: `name`, `role`, `last heard`
   and `marker-color` (gateway `#2563eb`, router and repeater roles
   `#dc2626`, client roles `#16a34a`, tracker and sensor `#d97706`).
6. Link: `https://geojson.io/#data=data:application/json,` followed by
   `encodeURIComponent(JSON.stringify(collection))`.
7. Reply with the link and a one-line summary ("12 nodes, 3 routers, 2 stale").

- **Can:** show every node the radio has a position for, with role and age.
- **Cannot:** go back over LoRa (the link is far longer than one message);
  show which nodes hear each other (that needs traceroutes, which cost
  airtime); verify positions, which every node reports about itself.
- **Privacy:** the map data sits after the `#`, which browsers never send to
  the geojson.io server; the page decodes it locally. Basemap tiles still come
  from a tile server, which sees the map area. The full link persists in chat
  and browser history, and anyone holding it sees the nodes, including your
  own: generate it only on explicit owner request, send it to the owner only,
  and never in reply to a mesh DM session.

The same recipe exists for MeshCore (openclaw-meshcore, docs/USE-CASES.md,
recipe 7); both lists use the same field names, so one instruction can draw
both meshes on one map.

## Troubleshooting

### Probe fails / no inbound messages

1. Confirm `transport` matches how the device is exposed (HTTP vs TCP vs serial).
2. For **tcp**, verify port **4403** and that a serial2tcp bridge is running if used.
3. For **http**, confirm the node HTTP API is enabled and `tls` matches the node.
4. For **serial**, check device permissions and the correct `/dev/*` path.

### Log line "dropping encrypted packet"

The node could not decode that packet: it belongs to a channel the node does not carry, or it
is a DM the node could not decrypt. This is expected on a busy mesh and needs no action. If
every packet is dropped, check that the node is not in transparent mode (`lora.transparent_mode`). To
receive a channel, add it on the node (same name and PSK as the other nodes use).

### HTTP vs TCP

- **HTTP** (`80`): request/response API wrapping protobuf (`/api/v1/fromradio`, `/api/v1/toradio`). The node decrypts.
- **TCP** (`4403`): continuous protobuf stream, same as Meshtastic Python `TCPInterface`. The node decrypts, as with HTTP.

This plugin supports both via official transports; you are not limited to a single HTTP wrapper.

## Configuration reference

| Key              | Type     | Default       | Description                            |
| ---------------- | -------- | ------------- | -------------------------------------- |
| `transport`      | string   | `"tcp"`       | `http`, `tcp`, or `serial`             |
| `host`           | string   | required*     | Host for http/tcp                      |
| `port`           | number   | transport dep.| 4403 (tcp), 80 (http), 443 (http with tls)              |
| `tls`            | boolean  | `false`       | HTTPS for `transport=http` only        |
| `serialPath`     | string   | required*     | Device path for `transport=serial`     |
| `baudRate`       | number   | `115200`      | Serial baud rate (9600–921600)         |
| `enabled`        | boolean  | `true`        | Enable channel                         |
| `channels`       | number[] | `[0]`         | Mesh channel indices to listen (0-7)   |
| `dmPolicy`       | string   | `"pairing"`   | DM access policy                       |
| `allowFrom`      | array    | `[]`          | Allowed DM senders                     |
| `defaultTo`      | string   | - | Default outbound target                |
| `dmIdentity`     | string   | `"known-keys"` | Identity gate for DMs: `"known-keys"` requires PKI from keybook-anchored numbers, `"strict"` from every DM, `"off"` restores 2026.10.35 |
| `commandIdentity`  | string   | `"verified"`   | Command authority: `"verified"` only from a PKI-verified DM with continuity, `"policy"` restores 2026.10.35 |
| `pairingIdentity`  | string   | `"verified"`   | Pairing challenges: `"verified"` only from a PKI-verified DM (forged senders get no reply/request); `"any"` legacy, replies still capped at 3 per 10 minutes per account |
| `approvalIdentity` | string   | `"key"`        | What a DM approval is valid for: `"key"` ties it to one key of the node and holds the DM of an approved node without an accepted key until the owner approves it; `"number"` accepts any key under the approved node number, as before (not recommended) |
| `weakDmHold`       | string   | `"hold"`       | DMs that did not arrive PKI-encrypted: `"hold"` keeps them from the agent, tells the owner in the main session without the text, and releases one message only on `/meshtastic_approve <code>` from an owner on a non-mesh channel; `"off"` admits them as before |
| `nodeBookExpiryDays` | number | `30` | Nodes not heard for this many days leave the node book (0 = never, max 3650). The gateway's own node and nodes with an unknown last-heard time are kept; key pins are kept |
| `stationHistoryDays` | number | `0` | Save one line of numbers per hour and keep it this many days (0 = off, max 365), to see how the mesh changes over time. See [DASHBOARDS.md](DASHBOARDS.md), "Station history" |
| `reportFooter` | boolean | `true` | Station reports, the dashboard widget and station maps end with one small line, "Generated with openclaw-meshtastic v<version> for OpenClaw by fintlp", linking the GitHub repository. `false` leaves it out. The line holds no data about your mesh |
| `pkiMismatch`    | string   | `"drop"` | Key-mismatch admission: `"drop"` refuses, `"unverified"` admits marked (legacy; an anchored mismatch is dropped under `known-keys`/`strict` anyway) |
| `pkiRepin`       | array    | `[]`          | Node ids whose stored key pins are cleared at channel start (rotation remediation; remove after re-pin) |
| `pkiManuallyVerified` | array | `[]`        | `!id`: trusts the first pinned key (TOFU) + requires PKI continuity and the verified mark; `!id=<base64 32-byte key>`: the only true out-of-band binding, use it for high-value contacts; never evicted |
| `groupPolicy`    | string   | `"disabled"`  | Broadcast access policy                |
| `groupMonitorMode` | string | `"digest"` | `digest` writes admitted channel messages to the group log; `session` routes them to agent sessions |
| `groupTransmit`  | boolean  | `false`       | Channel transmit switch. `false` refuses every channel-addressed send in the send path. `true` lets the agent send on channels, within `sendRateLimit.groupMaxSends`. The broadcast address (`!ffffffff`, `^all`) is refused in every configuration. Separate from `groupPolicy`, which only decides inbound admission |
| `groupLog` | object | `{ retentionHours: 72, maxBytes: 5242880, reactions: false, respectOkToMqtt: false, ownNodes: [] }` | Group log settings: `reactions` also logs emoji reactions, `retentionHours` 1 to 8760, `maxBytes` 65536 to 104857600, `respectOkToMqtt: true` skips default-key channel texts whose sender did not set OK to MQTT, `ownNodes` are always logged |
| `inboundTurnBudget` | object | on, follows the send limits: 10 per sender, 26 per account / 10 min on LongFast | Caps admitted agent turns. Default derived from `sessionSendRateLimit` (per sender) and the effective `sendRateLimit` (per account, follows `airtimeBudget`); `perSender`, `perAccount` and `windowMs` can only tighten it. Excess is dropped before routing with one log line per sender and window. Replays are not charged. |
| `groupAlerts` | object | `{ enabled: false, keywords: [], maxPerHour: 6 }` | Keyword alerts: logged group texts that contain a keyword (whole word, any case, text only) are appended to `state/meshtastic-group-alerts.jsonl` for an owner automation. Up to 50 keywords of 2 to 64 characters, optional `channels` (0 to 7), `maxPerHour` 1 to 60. Nothing on air, no agent turn. See [GROUP-LOG.md](GROUP-LOG.md) |
| `radioAlerts` | object | `{ enabled: false, watchNodes: [] }` | Warnings when the noise floor rises, reception drops, a watched node goes quiet or a battery is low. Written to `state/meshtastic-radio-alerts.jsonl` for an automation to forward; nothing on air. Needs `stationHistoryDays` of 14 or more for noise and reception. Limits can be set per node. See [RADIO-WARNINGS.md](RADIO-WARNINGS.md) |
| `sensorAlerts` | object | `{ enabled: false, allowFrom: [], minIntervalMs: 300000 }` | Detection-sensor packets from the listed node ids become a note in the main agent session (no agent turn, nothing on air). No wildcard; one note per node per `minIntervalMs` (min 10000). Packets are unverified. See README "Sensor alerts". |
| `groupAllowFrom` | array    | `[]`          | Allowed broadcast senders (empty + allowlist = nobody admitted, fail-closed) |
| `groups`         | object   | `{}`          | Per-channel policy (`channel:0`, etc.) |
| `groups.<id>.tools` | object | - | Group-wide tool baseline (`allow`, `alsoAllow`, `deny`) |
| `groups.<id>.toolsBySender` | object | - | Additional deny-only sender rules; keys `*`, `id:!xxxxxxxx`, or `channel:meshtastic:!xxxxxxxx` |
| `groups.<id>.requireMention` | boolean | `false` | Admit a channel message only when it mentions the agent. The exact group wins over `"*"` |
| `groups.<id>.enabled` | boolean | `true` | `false` turns this channel off (no admission, no log entry, no turn) |
| `groups.<id>.allowFrom` | array | - | Sender list for this channel, used in place of `groupAllowFrom` as the sender gate (see Group / broadcast policy). The exact group wins over `"*"` |
| `groups.<id>.skills` | string[] | - | Skill allowlist for turns from this channel |
| `groups.<id>.systemPrompt` | string | - | Extra system prompt for turns from this channel (only in `groupMonitorMode: "session"`) |
| `mentionPatterns`| array    | `[]`          | Regex patterns for mention detection   |
| `markdown`       | object   | - | Markdown rendering options             |
| `historyLimit`   | integer  | - | Group history limit                    |
| `dmHistoryLimit` | integer  | - | DM history limit                       |
| `contextVisibility` | string | `"all"`      | `all`, `allowlist`, or `allowlist_quote` |
| `airtimeBudget` | object | on, 9% of 1 h | Caps the bot's LoRa time on air: `enabled`, `dutyCyclePercent` (default 9, EU868 allows 10% for all node traffic), `windowMs` (default 3600000, 60000 to 86400000). Time on air from the node's reported preset (LongFast until reported). Persisted across restarts. A message over budget is refused whole with a retry hint. Measured guards from the node's own telemetry (under 5 min old): `nodeCeilingPercent` (default 10, node's TX share of the last hour incl. this message) and `busyChannelPercent` (default 25, 0 = off). All three percentages accept values up to 100 to loosen the limits (other regions, licensed operation): a security change, see README "Loosening the limits" |
| `sendRateLimit` | object | DM: derived from `airtimeBudget` (26 / 10 min on LongFast, 20 with it off); group: 3 / 10 min | Account packet guard: `enabled`, `maxSends` (explicit value replaces the derived one), `groupMaxSends`, `windowMs` (default 600000) |
| `sessionSendRateLimit` | object | `{ enabled: true, maxSends: 10, maxBytes: 2210, windowMs: 600000, groupMaxSends: 3 }` | Per producing session: DM packets, UTF-8 text bytes and group packets per window. Named accounts inherit the root; partial overrides deep-merge. See README "Safety by default" |
| `textChunkLimit` | number   | `200`         | Outbound chunk size in UTF-8 **bytes** (capped at 221, the radio payload limit) |
| `chunkNumbering` | boolean  | `false`       | Prefix each part of a multi-part reply with `[n/N] `. Costs 6+ bytes per part, counted against `textChunkLimit` |
| `streaming`      | object   | - | Host delivery settings: `chunkMode` (`length` or `newline`), `block.enabled`, `block.coalesce` (`minChars`, `maxChars`, `idleMs`). The older top-level `blockStreaming` and `blockStreamingCoalesce` keys are not accepted |
| `dms`            | object   | - | Per-DM overrides keyed by peer id, e.g. `historyLimit` |
| `responsePrefix` | string   | - | Prefix for outbound messages           |
| `mediaMaxMb`     | number   | - | Max media size in MB                   |
| `logInboundMessageContent` | boolean | `false` | `true` adds up to 80 characters of message text to inbound log lines. Off: metadata only |
| `linkWatchdogSeconds` | integer | `300` | Rebuilds the connection when no data at all comes from the radio for this many seconds while the socket stays open. The radio answers the local 30 s heartbeat, so a healthy link never stays silent that long. Nothing is sent on air. `0` turns it off, otherwise 60 to 3600 |
| `durability`     | object   | on            | Inbound at-least-once delivery across restarts: `enabled` (true), `retentionDays` (30, 1 to 365), `maxEvents` (50000), `pruneBatch` (1000), `maxReplayAgeMs` (3600000; older pending messages are dead-lettered, not replayed), `maxDispatchAttempts` (3, 1 to 10), `leaseMs` (300000), `dbPath` (default `state/meshtastic-durability-<accountId>.sqlite`). See README "Inbound durability" |
| `name`           | string   | - | Display name of the account            |
| `accounts`       | object   | - | Multi-account configuration            |
| `defaultAccount` | string   | - | Default account name                   |

\* `host` for http/tcp; `serialPath` for serial.

Multi-account scaffolding uses `channels.meshtastic.accounts` like other channels.
