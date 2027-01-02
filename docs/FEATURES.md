# Features

Everything this plugin can do, on one page: what it is, whether it is on, how to switch it, where to read more, and which tests cover it. This is an index. How a feature works is explained only behind the links.

- **Default:** what you get without any configuration. Settings are under `channels.meshtastic`. The full list is in the [configuration reference](meshtastic.md#configuration-reference), and what each setting risks is in the [operate skill](../bundled-skills/meshtastic-operate/SKILL.md#settings-at-a-glance).
- **Tests:** `send` stands for `src/send.test.ts`. Names after "on air" are cases of the [radio tests](../radio-tests/RUNBOOK.md), which run on real nodes.
- **(next)** is on `main` but not in a release yet. The [changelog](../CHANGELOG.md) says since when a feature exists.

## The feature tree

- [Connection and setup](#connection-and-setup): TCP, HTTP, USB serial, setup wizard, one-line setup, environment variables, several nodes, probe
- [Direct messages](#direct-messages): chat, long replies, threaded replies, emoji reactions, prompt hints
- [Channels](#channels): listening, group log, session mode, transmitting, rules per channel, public channel warning
- [Who gets in](#who-gets-in): pairing, end-to-end encryption, identity check, approvals tied to keys, held weak DMs, key rotation, replay protection, access tiers, security audit
- [Airtime and flood protection](#airtime-and-flood-protection): airtime budget, busy channel brake, send limits, turn budget
- [Reliability](#reliability): messages survive a restart, link watchdog, crash protection
- [Monitoring and reports](#monitoring-and-reports): node book, dashboard, report, map, history, radio warnings, summaries, alerts
- [Commands and skills](#commands-and-skills)
- [Not possible, on purpose](#not-possible-on-purpose)

## Connection and setup

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Connect over TCP | on, port 4403 | `transport`, `host`, `port` | [Transports](meshtastic.md#transport-modes) | `transport`, `stream-framing`, `device-client.configure` |
| Connect over HTTP or HTTPS. Receiving over HTTP, direct messages included, is tested on a real node. Sending is not | off | `transport: "http"`, `tls` | [HTTP](meshtastic.md#http-transport-http) | `device-client.http`, `device-client.http-node`, `monitor.http` |
| Connect over USB serial. Not tested on a real node yet | off | `transport: "serial"`, `serialPath`, `baudRate` | [Serial](meshtastic.md#serial-transport-serial) | `transport`, `stream-framing` |
| Setup wizard that checks the node before it saves anything | - | `openclaw onboard` | [First DM](../README.md#from-a-node-on-your-lan-to-your-first-dm-in-3-minutes) | `setup-detect`, `setup-core`, `setup-group-write` |
| Setup in one line | - | `openclaw channels add meshtastic` | [First DM](../README.md#from-a-node-on-your-lan-to-your-first-dm-in-3-minutes) | `setup-contract` |
| Node from environment variables | - | `MESHTASTIC_HOST` and others | [Variables](meshtastic.md#environment-variables-default-account) | `setup-contract` |
| Switch the channel off without removing it | on | `enabled` | [Reference](meshtastic.md#configuration-reference) | `config-schema` |
| Several nodes on one gateway, each with its own settings | one node | `accounts`, `defaultAccount`, `name` | [Reference](meshtastic.md#configuration-reference) | `accounts`, `account-default-inheritance`, `session-config-inheritance` |
| Check the connection without disturbing it | - | `openclaw channels status --probe` | [Probe](meshtastic.md#probe-and-status) | `probe`, `probe.live-connection` |

## Direct messages

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Two-way chat with your agent | on, after pairing | `dmPolicy` | [Access control](meshtastic.md#access-control) | `inbound.behavior`, `send`, on air: `dm-pki` |
| Send a message from the command line or from an agent | - | `openclaw message send`, `defaultTo` | [Targets](meshtastic.md#target-grammar) | `normalize`, `channel.outbound`, on air: `cli-dm-known-key` |
| Long replies split by bytes, never inside a character or an emoji | on, 200 bytes | `textChunkLimit` | [Chunking](meshtastic.md#outbound-chunking) | `chunk-unicode`, on air: `chunking` |
| Numbered parts, `[1/3]` | off | `chunkNumbering` | [Chunking](meshtastic.md#outbound-chunking) | `chunk-numbering` |
| Threaded replies in the app | on | - | [Reply-to](meshtastic.md#reply-to) | `message-adapter` |
| Emoji reactions reach the agent as a note, never as a turn | on | - | [Tapbacks](meshtastic.md#tapbacks-emoji-reactions) | `tapback`, `monitor.tapback`, `inbound.reaction`, on air: `tapback-in` |
| Parts of a reply while it is written | OpenClaw's default | `streaming` | [Reference](meshtastic.md#configuration-reference) | `block-streaming` |
| Short hints for the agent: plain text, packet size, no relaying | on | - | [Prompt hints](AGENT-SCOPING.md#prompt-hints-from-the-plugin) | `agent-prompt` |
| Hidden characters are removed from texts and names | on | - | [Security design](../SECURITY.md#security-design) | `mesh-text` |

## Channels

Listening and transmitting are two separate switches, and both are off.

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Listen to channels, with a list of channels and senders | off | `groupPolicy`, `groups`, `channels`, `groupAllowFrom` | [Group policy](meshtastic.md#group--broadcast-policy) | `inbound.behavior`, `group-root-inheritance` |
| Write what is heard to a log, without waking the agent | on when listening | `groupMonitorMode: "digest"`, `groupLog` | [Group log](GROUP-LOG.md) | `group-log`, `monitor.digest`, `digest-isolation` |
| Log public channels only from senders who allow it (OK to MQTT) | off | `groupLog.respectOkToMqtt`, `groupLog.ownNodes` | [Consent](GROUP-LOG.md#sender-consent-ok-to-mqtt) | `ok-to-mqtt` |
| Log emoji reactions, too | off | `groupLog.reactions` | [Reactions](GROUP-LOG.md#emoji-reactions) | `digest-isolation` |
| Start an agent turn for a channel message | off | `groupMonitorMode: "session"`, `mentionPatterns` | [Group sessions](AGENT-SCOPING.md#group-sessions-opt-in-only) | `inbound.behavior`, `monitor.digest` |
| Rules per channel: tools, denied tools per sender, mention, prompt | none | `groups` | [Group policy](meshtastic.md#group--broadcast-policy) | `policy.tools-by-sender` |
| Transmit on a channel, at most 3 packets in 10 minutes | off | `groupTransmit` | [Safety by default](../README.md#safety-by-default-an-agent-with-a-transmitter) | `send` |
| Warn when an admitted channel uses a public key | on | - | [Encryption](meshtastic.md#encryption) | `monitor.channel-key` |

## Who gets in

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| New contacts need your approval | on | `dmPolicy: "pairing"`, `allowFrom`, `openclaw pairing approve` | [DM policies](meshtastic.md#dm-policies) | `inbound.behavior` |
| Replies go out only with end-to-end encryption (PKI) | on, no switch | - | [Outbound DMs](meshtastic.md#outbound-dms-pki-only) | `send.pki`, `pki-dm.encode`, on air: `cli-dm-unknown-key` |
| Check that a sender is who the number says | on | `dmIdentity`, `commandIdentity`, `pairingIdentity`, `pkiMismatch` | [Trust model](meshtastic.md#sender-identity-trust-model) | `identity-gate`, `mcp07-identity-gate`, `monitor.pki` |
| An approval counts for one key of a node, not only for its number | on | `approvalIdentity` | [Approvals and keys](meshtastic.md#approvals-and-node-keys) | `approval-keys`, `monitor.approval-key` |
| Weakly encrypted DMs wait for the owner | on | `weakDmHold`, `/meshtastic_approve`, `/meshtastic_deny` | [Held DMs](meshtastic.md#held-weak-encryption-dms) | `weak-dm-hold`, `weak-dm-notify`, on air: `weak-dm` |
| Accept a new key after a reset, or confirm a key by hand | - | `pkiRepin`, `pkiManuallyVerified` | [Key book](meshtastic.md#key-book-sender-key-pins) | `node-book.keys` |
| Mark signed channel messages (node firmware 2.8) | on | - | [Trust model](meshtastic.md#sender-identity-trust-model) | `monitor.signed`, `signed-grade` |
| Drop recorded DMs that are sent again, for 30 days | on | - | [Sender identity](../README.md#sender-identity-what-you-can-and-cannot-trust) | `dm-replay`, `inbound.dm-replay`, on air: `replay-fresh`, `replay-24h` |
| Two access tiers: guests without tools, and your own nodes | not set up | recipe | [Access tiers](../bundled-skills/meshtastic-operate/access-tiers.md) | `access-tiers` |
| `openclaw security audit` reports risky tools behind the mesh | on | - | [Audit](AGENT-SCOPING.md#the-audit-checks-this-for-you) | `tool-exposure` |

## Airtime and flood protection

A message over a limit is refused as a whole, before anything goes on air. Details for all rows: [Safety by default](../README.md#safety-by-default-an-agent-with-a-transmitter).

| Feature | Default | Setting or command | Tests |
| --- | --- | --- | --- |
| Limit for the bot's own time on air, kept over restarts | 9% of an hour | `airtimeBudget` | `airtime`, on air: `airtime-ledger` |
| Limit for everything the node transmits | 10% of an hour | `airtimeBudget.nodeCeilingPercent` | `airtime-guards` |
| Wait while the channel is busy | from 25% load | `airtimeBudget.busyChannelPercent` | `airtime-guards` |
| Packet limit per node connection | 26 in 10 minutes on LongFast | `sendRateLimit` | `rate-limit` |
| Packet limit per agent session | 10 in 10 minutes | `sessionSendRateLimit` | `session-rate-limit` |
| Limit for agent turns that the mesh can start | follows the send limits | `inboundTurnBudget` | `turn-budget`, on air: `turn-budget` |

## Reliability

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Messages survive a restart, and repeats are answered once | on | `durability` | [Durability](../README.md#inbound-durability-on-by-default) | `durability` |
| Reconnect when the radio goes silent | on, 300 s | `linkWatchdogSeconds` | [Reference](meshtastic.md#configuration-reference) | `link-watchdog`, `monitor.link-watchdog` |
| Faults on the link stay away from the gateway | on | - | [Security design](../SECURITY.md#security-design) | `gateway.crash-guard`, `device-queue-guard`, `unknown-variant-guard` |

## Monitoring and reports

All of it reads what the radio already knows. Nothing goes on air, and alerts go to your own chats, never to the mesh.

| Feature | Default | Setting or command | More | Tests |
| --- | --- | --- | --- | --- |
| Node book: stations heard, signal, hops, battery, position, GPS of the own radio | on, 30 days | `nodeBookExpiryDays` | [Node book](meshtastic.md#node-book) | `node-book`, `monitor.nodebook`, on air: `heard-stamps` |
| Live dashboard in the Control UI and the apps | on request | `meshtastic.dashboard.snapshot` | [Dashboard](DASHBOARDS.md#live-dashboard) | `dashboard`, on air: `dashboard-feed` |
| Station report as a picture or PDF | on request | `meshtastic.dashboard.report` | [Report](DASHBOARDS.md#station-report) | `dashboard` |
| Station map, drawn offline | on request | ask the agent | [Map](DASHBOARDS.md#station-map) | `station-map` |
| Station history: one line of numbers per hour | off | `stationHistoryDays` | [History](DASHBOARDS.md#station-history) | `station-history` |
| Warn when noise or reception gets worse, a node of yours goes silent, or a battery is low | off | `radioAlerts`, noise and reception also need `stationHistoryDays` | [Radio warnings](RADIO-WARNINGS.md) | `radio-alerts`, `radio-alerts-source`, `monitor.radio-alerts` |
| Summary of the channels, every hour or every evening | off | group log and an automation with `meshtastic.channel.summary` (next) | [Recipe](../bundled-skills/meshtastic-operate/monitor-recipe.md) | `group-log`, `channel-summary` |
| Alert when a word is written on a channel | off | `groupAlerts` | [Keyword alerts](GROUP-LOG.md#keyword-alerts-groupalerts-off-by-default) | `group-alerts` |
| Alert from a detection sensor | off | `sensorAlerts` | [Sensor alerts](../README.md#sensor-alerts-off-by-default) | `sensor-alerts`, `monitor.sensor` |
| Message text in the gateway log | off | `logInboundMessageContent` | [Privacy](meshtastic.md#privacy-and-logging) | `monitor.behavior`, `monitor.logging` |
| Credit line under reports and maps | on | `reportFooter` | [Footer](DASHBOARDS.md#look-and-footer) | `dashboard`, `station-map` |

## Commands and skills

The commands work only for the owner, and never over the mesh.

| Feature | What it does | More | Tests |
| --- | --- | --- | --- |
| `/meshtastic_approve`, `/meshtastic_deny` | release or discard a held DM. Without a code they list what is held | [Held DMs](meshtastic.md#held-weak-encryption-dms) | `weak-dm-hold` |
| `/meshtastic_log_clear` | shows or deletes the stored channel messages | [Clearing the log](GROUP-LOG.md#clearing-the-log) | `log-commands` |
| Skill `meshtastic-operate`, part of the plugin | the agent helps the owner with status, settings, reports and faults | [Skill](../bundled-skills/meshtastic-operate/SKILL.md) | `skills` |
| Skill `meshtastic-connect`, separate on ClawHub | first installation by chat | [Skill](../skills/meshtastic-connect/SKILL.md) | `skills` |

The other settings are standard OpenClaw settings that the host handles: `contextVisibility`, `dmHistoryLimit`, `dms`, `historyLimit`, `markdown`, `mediaMaxMb`, `responsePrefix`.

## Not possible, on purpose

- Send to the broadcast address. The code refuses it with every setting. Channels need `groupTransmit`.
- Send a DM without end-to-end encryption.
- Change settings of the radio. The plugin sends no admin messages.
- Use MQTT or a cloud service. The plugin talks only to your node.
- Send emoji reactions, pictures or files.

## Keeping this page right

A change that adds, removes or switches a feature changes its row here in the same pull request. `src/features-doc.test.ts` fails when a setting or an owner command is missing here, or when a named test, radio case or linked file does not exist. It does not check that the words are true.
