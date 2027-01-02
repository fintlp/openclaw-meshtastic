# openclaw-meshtastic

**An AI agent on your Meshtastic mesh.** This plugin connects your [OpenClaw](https://docs.openclaw.ai) gateway to a Meshtastic node over the **official protobuf stack** and puts your agent on the radio: reachable by direct message from any node in range. Your message travels by radio, with no internet and no MQTT needed on the way. Add a local AI model and the whole loop runs off-grid.

> **Maintained line:** this is the actively maintained fork (`fintlp/openclaw-meshtastic`). Upstream (`skrashevich/openclaw-meshtastic`) has been dormant since May 2026. Fixes are offered upstream as PRs; releases ship here. See the compatibility & maintenance policy below.

## What you can do with it

- **Off-grid messaging assistant.** Your agent (the same one that knows your notes, your calendar, your home automation) answering DMs from a €25 LoRa handheld with zero internet in the path. Mesh in, answers out.
- **Emergency / backup channel.** When the internet dies, the mesh doesn't. A node on your LAN and a local AI model keep your agent answering when everything else is dark.
- **Unattended-site monitor.** Put a node somewhere remote (attic, shed, mountain hut with a solar panel) and ask it how it's doing. Meshtastic's telemetry (battery, voltage, channel utilization) rides the same mesh as the chat.
- **Field-expedition comms hub.** A gateway at base camp, handhelds in the field. Everyone DMs the hub; the hub answers: weather, schedules, "where is everybody."
- **A daily briefing of your mesh.** "What happened on the mesh today?" gets a real answer. You get a summary of the channels you choose to log, every hour or every evening, with messages in other languages translated, in your WhatsApp, Telegram or other chat. It is written by a model call without any tools, because the messages come from strangers. Logging is off until you turn it on, and it keeps other people's messages for 72 hours at most.
- **Keyword alerts.** A message to your own chat as soon as someone writes "help", "emergency" or any word you pick on a logged channel. At most 6 alerts an hour, so it never turns into noise.
- **Radio warnings.** Your agent's chat gets a message when the noise rises, reception drops, a node you own goes quiet or a battery runs low. You choose per node what you want to hear about. Off by default, no airtime. See [docs/RADIO-WARNINGS.md](docs/RADIO-WARNINGS.md).
- **Station and network statistics.** Ask in plain words: which stations did we hear today, who is closest, which nodes are routers, which ones run low on battery, how busy is the channel, how many packets went bad. The answers come from your radio's own data, with zero airtime.
- **Node map on demand.** Ask "show me the mesh" on WhatsApp or Telegram and get a map of every station your gateway knows: your gateway in the centre, distance rings and bearings, colour by last heard. It is drawn offline (no map tiles, no network), and the agent sends it as an image or PDF. Zero airtime. An interactive geojson.io link is there too, on request. See [docs/DASHBOARDS.md](docs/DASHBOARDS.md).
- **Dashboard and station reports with charts.** A live dashboard in the Control UI and the OpenClaw apps, or a station report sent as an image or PDF to any chat or email: stations heard, channel use, the bot's airtime budget and channel traffic per hour. Read-only, no positions or keys. See [docs/DASHBOARDS.md](docs/DASHBOARDS.md).
- **A touch display on the wall.** The separate project [Mesh Monitor Station](https://github.com/fintlp/mesh-monitor-station) turns a Raspberry Pi with a touch display into a screen for your mesh: stations heard, noise and warnings and, if you allow it, channel messages and a map. It gets them from this plugin, through OpenClaw. See [docs/STATUS-PANEL.md](docs/STATUS-PANEL.md).
- **Mesh-community bot.** A pairing-gated assistant on your local mesh. New contacts get a pairing challenge, you approve the ones you know, and the defaults keep it from ever becoming airtime spam.

Meshtastic is the largest LoRa mesh ecosystem there is: cheap hardware, phone apps for every platform, an enormous community. This plugin deliberately talks to your node the way the official apps do (protobuf over TCP/HTTP/serial), not through MQTT or any broker. Between your node and your gateway, your messages stay on your own network, with no broker and no account in between.

### A circuit breaker for every agent session

**A runaway AI session cannot take your radio network down.** Every send passes through two circuit breakers: a per-session limit that stops one looping or compromised agent session before it can drain the shared allowance, and the existing account-wide backstop for DMs and opted-in group sends. An over-limit send is refused before radio I/O and logged with a retry delay, never queued to flood the mesh later. It is enabled by default, needs no extra service or setup, and does not change Telegram or any other channel. See [Safety by default](#safety-by-default-an-agent-with-a-transmitter) for the exact limits and the small print, including which older-host sends remain account-only and why plugin auto-replies are still covered.

## From a node on your LAN to your first DM in ~3 minutes

1. **Get a node on your network.** Any Meshtastic device with WiFi (a Heltec V3, a T-Beam, a LilyGo) running current firmware. No WiFi on the board? A USB-serial node works too, directly or through a [serial2tcp bridge](https://github.com/skrashevich/go-meshtastic-serial2tcp).
2. **Install the plugin and run the guided setup:**

   ```bash
   openclaw plugins install clawhub:@fintlp/openclaw-meshtastic
   openclaw onboard   # choose Meshtastic
   ```

   Use the scoped name `@fintlp/openclaw-meshtastic`. The unscoped ClawHub listing `openclaw-meshtastic` is the dormant upstream build from May 2026, without the send limits, the identity gate or inbound durability.

   `openclaw plugins inspect` will show Trust `provenance-invalid` for community ClawHub plugins: that is expected, not a fault (details in [docs/PUBLISHING.md](docs/PUBLISHING.md)).

   The wizard asks how the gateway reaches your node (TCP 4403 / HTTP 80 / USB serial), **probes the connection before writing anything** (with targeted fixes for the classic traps: see below), reads the node's identity (ID, name, LoRa region) off the radio, and walks you through access policy with the safe defaults pre-selected.

   Prefer to be guided by chat? Tell your OpenClaw agent: "Install the skill @fintlp/meshtastic-connect and connect my Meshtastic node."
3. **Send yourself a DM** from a second device: a handheld, or the phone app paired to another node. Watch your agent answer. Over LoRa.

Prefer one-liners? Fully non-interactive:

```bash
openclaw channels add meshtastic --transport tcp --host 192.168.1.10
# flags: --transport tcp|http|serial --host h[:port] --tls --serial-path /dev/cu.usbserial-0001
#        --baud-rate 115200 --dm-policy pairing|allowlist|open|disabled --group-transmit
```

Two gotchas cost real evenings, so the wizard defuses them in-flow (and they live at the top here too):

- **TCP is 4403, HTTP is 80.** TCP (protobuf stream) is port **4403**; HTTP (the node's web server API) is port **80**, or **443** for HTTPS with the node's self-signed certificate, which the gateway does not trust. Both run on ESP32 nodes with WiFi. Picking "http" and pointing at 4403 (or vice versa) fails in ways that look like everything *except* a wrong port. The wizard's probe detects exactly this and offers to switch. When in doubt: `transport: "tcp"`, port 4403. Up to 2026.12.3 the plugin defaulted HTTP to port 4433, which the firmware does not listen on by default.
- **The node decrypts, not the plugin.** On every transport the node hands over packets it already decrypted, with its own channel keys and its PKI key. A packet that still arrives encrypted belongs to a channel the node does not carry; the plugin drops it.

Five minutes of [docs/meshtastic.md](docs/meshtastic.md) saves the evening.

## What it does, in one breath

- **Direct messages (DMs):** full two-way chat, with pairing/allowlist/open access control.
- **Mesh broadcast channels:** per-channel group policy (`disabled` by default, channel traffic never triggers the agent unless you opt in), plus a code-level guard: channel replies stay **refused in the send path** until you set `groupTransmit: true`. More on that choice below.
- **Three official transports:** TCP (4403, default), HTTP (node API), USB serial.
- **Node-side decryption** on every transport: channel PSKs and PKI DMs are decrypted by the radio, and the plugin keeps no keys.
- **Reply-to threading, multi-account, multi-agent binding.**
- **Byte-accurate outbound chunking.** Long replies are split to a UTF-8 **byte** budget (`textChunkLimit`, default 200 bytes) and capped at the 221-byte radio payload limit: larger configured values are clamped with a one-time log note. Whitespace boundaries are preferred and hard splits happen only at grapheme clusters, so combined characters (emoji sequences, flags, niqqud, tashkeel, decomposed accents) never break across parts. The plugin does the whole split itself (the host does not pre-chunk). Optional `chunkNumbering: true` prefixes each part of a multi-part reply with `[n/N] `.
- **Tapbacks (emoji reactions)** reach the agent as a note on its next turn, never as a turn of their own, so a thumbs-up cannot trigger a reply. See [docs/meshtastic.md](docs/meshtastic.md#tapbacks-emoji-reactions).
- **Airtime and turn budgets.** The bot's time on air is capped at 9% of a rolling hour by default, and the number of agent turns the mesh can start follows that budget. See [Safety by default](#safety-by-default-an-agent-with-a-transmitter).

## Safety by default: an agent with a transmitter

Connecting an AI agent to a LoRa mesh is different from connecting it to a chat app. There is no network perimeter on the radio: anyone with an inexpensive board can DM your node. And everything transmitted on a channel is heard by every node in range: there is no edit button and no delete button on the airwaves.

The guardrails here are layered, and the important one is structural:

1. **In the code.** The send path refuses every channel- or broadcast-addressed message by default (no matter what any agent session asks for) and automated tests pin the refusal. The reserved broadcast address itself (node number `4294967295` / `!ffffffff`, or the `^all` alias) is refused **unconditionally**, no config flag, `groupTransmit` included, ever sends to it. Meshtastic channels are how fleets coordinate, so for channel traffic there is exactly one way through: an explicit **`groupTransmit: true`** in `channels.meshtastic`. Removing the refusal would take a deliberate code change; enabling channel transmission takes a deliberate config change.
2. **In the defaults.** **`dmPolicy: "pairing"`** (every new contact needs your explicit approval) and **`groupPolicy: "disabled"`** (channel traffic never triggers the agent unless you opt in). Both stay in force even with `groupTransmit` on. The two directions are separate: **`groupTransmit: false` stops your agent from transmitting on channels, it does not stop inbound channel messages from triggering the agent.** Inbound channel traffic is governed by `groupPolicy`: `"disabled"` (the default) drops it, `"open"` admits it, and `"allowlist"` admits only the channels you list. Note that `"allowlist"` gates **channels and senders in two separate steps**: a listed channel with no `groupAllowFrom` (and no per-group `allowFrom`) admits **nobody** (fail-closed); pair the channel list with explicit senders and `requireMention: true` (see [Receiving from a channel](#receiving-from-a-channel-opt-in-explicit)).
3. **In your agent's instructions (recommended).** Give your agent a standing rule to never speak on mesh channels unprompted: belt and suspenders on top of layer 1.

Why so strict? LoRa airtime is a shared commons. An agent that chats on a public channel degrades the mesh for everyone in range. Keep `groupTransmit` off unless you have a reason.

A second structural rail caps total output: the **flood guard** budgets outbound airtime packets per rolling window (for DMs, as many full-size packets as fit the airtime budget's share of the window, 26 per 10 minutes on LongFast, or 20 with the airtime budget off; a stricter 3 per 10 minutes for group channels) and refuses with a retry hint when the budget is exhausted, before the first frame goes on air. A message is always sent whole or refused whole, never partially aired. Tune via `sendRateLimit` (`maxSends`, `groupMaxSends`, `windowMs`, `enabled`); an explicit `maxSends` replaces the derived value.

Above both sits the **airtime budget** (`airtimeBudget`, on by default). It charges every packet the bot sends its real LoRa time on air and refuses a message whole when the bot would pass **9% of a rolling hour (324 s)**. EU868 allows 10% (360 s per hour) on the 869.4 to 869.65 MHz sub-band for everything the node transmits, so 1% stays free for relays, telemetry and ACKs. Time on air follows the Semtech LoRa formula from the node's own radio settings, which the node reports at connect (LongFast is assumed until then): a full-size packet takes about 2 s on LongFast and about 13.5 s on LongSlow, so a slow preset gets far fewer packets. Packet size is the text plus 40 bytes of conservative protocol overhead. Charges are kept in `~/.openclaw/state/meshtastic-airtime-<account>.json` (mode 0600), so a restart or boot loop does not reset the budget. Settings: `enabled`, `dutyCyclePercent` (default 9), `windowMs` (default one hour). Outside EU868 there may be no duty-cycle rule, but the budget still keeps the bot from hogging a shared channel.

Two **measured guards** sit on top, fed by the node's own telemetry. With a client connected, the firmware sends its own device metrics to the client about once a minute; a measurement older than 5 minutes is ignored. The **node ceiling** (`nodeCeilingPercent`, default 10) refuses a message when the node's measured TX share of the last hour (`airUtilTx`, which counts everything the node sends, relays and telemetry included) plus this message would pass it. The **busy-channel brake** (`busyChannelPercent`, default 25, `0` turns it off) refuses while the node measures channel utilization at or above it; 25% is the limit at which the firmware itself holds back its polite traffic. Both refuse whole with a retry hint and charge nothing.

**Loosening the limits** is allowed, for example outside EU868 or for licensed amateur operation outside the 10% sub-band: `dutyCyclePercent`, `nodeCeilingPercent` and `busyChannelPercent` accept any value up to 100, and an explicit `sendRateLimit.maxSends` replaces the derived one. Raise `dutyCyclePercent` and `nodeCeilingPercent` together, since the measured ceiling still stops the bot at 10% of the node's hour otherwise. The derived packet limit and the inbound turn budget follow the raised budget. **Warning:** a looser budget lets a looping or compromised session put far more traffic on a shared frequency. You are responsible for the band rules that apply to you, and the firmware still enforces the region's duty cycle unless you override it on the node. Treat every loosening as a security change.

Before that final account rail, `sessionSendRateLimit` limits each resolved account + producing `sessionKey` to **10 DM radio packets and 2210 trimmed UTF-8 text bytes per 10 minutes**. Opted-in group sends have a separate **3-packet and 2210-byte session budget**, so ordinary two-packet group replies still work. Enforcement is synchronous after final UTF-8 chunking and before device connect or the old account/class guard; group classification uses the normalized target, including prefixed aliases. Fanout from one producing key shares one budget, so `dmScope: "main"` can make this a tighter shared DM cap across multiple DM conversations. Named accounts inherit the top-level object, and explicit partial account overrides deep-merge field-by-field; only an account-level `enabled: true` deliberately re-enables a top-level opt-out. Accepted sends are charged at admission without refund after later delivery failure. Excess throws a typed `SendRateLimitExceededError` subtype with `retryAfterMs` and one metadata-only plugin warning (the host `onError` may additionally log that typed failure); nothing is queued, deliberately replacing the original queue/backpressure request. A single send above either cap must be split or tuned because waiting alone will not admit it. Missing, empty, or whitespace-only keys stay account-only. On **2026.10.5**, host-driven adapter sends without a producing key are account-only too, but plugin auto-replies still carry the route key and remain session-limited; the host floor is unchanged. `sessionSendRateLimit.enabled: false` disables only this layer. `sendRateLimit`, `groupTransmit`, and every group admission/refusal rule stay independent. The plugin registers **zero global message hooks**, so Telegram preview and legacy auto-reply behavior are untouched.

An **inbound turn budget** bounds the other direction: how many agent turns the mesh can start. By default it follows the airtime budget: at most as many turns per sender as the per-session send limit allows packets (`sessionSendRateLimit`, 10 per 10 minutes) and per account as the account send limit (`sendRateLimit`, which follows the airtime budget: 26 per 10 minutes on LongFast). Every answered turn costs at least one packet, so more turns than that could never all be answered on air. If you change the send limits or the airtime budget, the turn budget follows. `inboundTurnBudget` can only make it tighter: `perSender` and `perAccount` above the airtime value are clamped, and `windowMs` can only lengthen the window. It runs after admission (pairing, allowlists, identity gate) and before routing and the durability store, on live traffic only. Over budget, the message is dropped: no agent turn, no reply, no airtime, and one log line per sender and window (`drop inbound turn (sender budget)` or `(account budget)`). It protects model cost and the agent from a paired node, or someone spoofing its node number, that floods the gateway. State is in memory and resets on restart. `inboundTurnBudget.enabled: false` turns it off.

If your node advertises a GPS position, that position is broadcast to every node in range: publish one you are comfortable sharing with strangers.

### Network exposure: protect the node's API

The node's client API has no login on ESP32 boards. Anyone who can reach TCP port 4403 (or the node's web server on ports 80 and 443) on your network can read every message the node decrypted, PKI DMs included, and send admin commands that change channels, keys and admin keys. Per-connection authorization exists only on some nRF52 builds. The plugin cannot close this gap; the network has to.

- Put the node on its own VLAN or SSID, and allow its API port only from the gateway host. Block traffic from the node to the rest of your LAN.
- Consider managed mode (`security.is_managed` with an `admin_key` set): the node then ignores config changes from local API clients, so a LAN client can no longer rewrite channels or keys. It can still read traffic. You then change settings by remote admin from a device that holds the admin key. Test that remote admin works before you rely on it: managed mode also refuses local admin over USB serial and Bluetooth, and firmware 2.6.13 and later will not enable it without an admin key. If you lose the device with the admin key, only a factory reset or reflash gets you back in. The plugin sends no admin messages, so managed mode does not affect it.
- Keep `admin_channel_enabled` off.
- USB serial avoids network exposure entirely (the serial transport is not yet production-tested).

### Sender identity: what you can and cannot trust

Meshtastic encrypts channel traffic with AES-CTR and a shared channel PSK. **AES-CTR authenticates neither the sender nor the ciphertext**, and the node decrypts channel traffic exactly that way (see [Encryption](#encryption)). Since firmware 2.5, direct messages can instead be encrypted per-node (PKI): the radio AEAD-decrypts them with the sender key pinned in its own node database and stamps the packet `pki_encrypted` plus the sender's public key. Every inbound message carries a structured **sender-identity grade**, shown to the agent as channel context next to the sender id, never as part of the message text, so a sender cannot forge the annotation by typing it. The four grades:

- **`psk-grade`: a claim, not proof.** The packet was channel-PSK decrypted by the node or arrived in cleartext. Anyone holding the channel PSK can transmit a packet carrying any `from` number, and on the factory-default PSK (`AQ==`) channel, that means anyone in range. Treat channel sender identity, and DMs on a PSK channel, as convenience-grade. Always.
- **`pki-verified`: the attached radio's cryptographic claim, with continuity.** The radio's firmware AEAD-decrypted the packet with the per-node key its node DB pins for the sender number, **and** this plugin's keybook has continuity for that key: the first-seen key is pinned, and every later sighting must match it. **Read the trust root before relying on this grade:** it certifies the *attached radio's claim* about the packet, not physical reality, a compromised gateway-side radio (or hostile firmware flashed onto it) can set `pki_encrypted` and write arbitrary key bytes into any packet, undetectable from here, and the grade inherits the TOFU windows listed below. The attached radio belongs to your physical trust perimeter: protect and inventory it accordingly.
- **`signed`: a broadcast the attached radio reports as signed, with continuity. Annotation only.** Firmware 2.8 nodes on `packet_signature_policy` BALANCED or STRICT sign their broadcasts with XEdDSA. The receiving radio checks the signature against the key its node database holds for the sender and reports the result in `MeshPacket.xeddsa_signed`. A broadcast gets this grade only when the radio reports a valid signature **and** the key the radio's node database holds for that sender is the keybook pin (the same continuity rule as `pki-verified`). The annotation carries no key fingerprint and no `firstContact`: the radio does not say which key it verified with, and the plugin learns the radio's key only at connect and from PKI packets, so a key the radio switched to in between could otherwise be shown with the old pin's fingerprint. `signed` therefore claims only that the radio verified a signature. The plugin learns the node database's key only from the node's own reports (the NodeInfo replay at connect and PKI packets), never from User or NodeInfo packets heard on the mesh, which anyone can send for any node number. The message stays `psk-grade`, and the annotation says why, when that key conflicts with the pin or an eviction tombstone, when there is no pin (key store full, or just after a re-pin), or when any conflicting key was seen for the sender since its last clean NodeInfo replay. The grade has the same trust root as `pki-verified` (the attached radio's claim, TOFU pinning). It changes nothing at the identity gate: a `signed` message has exactly the rights of a `psk-grade` one, and group traffic never carries command authority. Direct messages are never graded `signed`. Older firmware, and relays older than 2.8 (which strip signatures), simply produce `psk-grade`.
- **`mismatch`, never verified.** The packet's PKI provenance conflicts with the pinned key (or carries no key material at all). A mismatch surfaces three ways: the agent-visible annotation (with key fingerprints, full keys are never logged), a distinct Gateway log line, and a structured record in the keybook. Since 2026.11.1 a mismatch is **refused by default** at the identity gate (see below). `channels.meshtastic.pkiMismatch: "unverified"` is a legacy escape hatch: under `known-keys`/`strict` an anchored mismatch is still dropped by the later rules, so it only changes the outcome for unanchored anomalies or with `dmIdentity: "off"`. A mismatching sender is never admitted as `pki-verified` under any setting, and tier-3-class actions must fail closed on a mismatch regardless.

**TOFU limits (read these before trusting `pki-verified`):**

- **First-contact race.** The first key learned for a node number owns the pin: whoever's advert is heard first. Pinning is the defense against *later* spoofing: firmware ≥ 2.7.6 drops whole adverts whose key mismatches the stored one, and this plugin does the same, except the plugin also *tells* you (the radio drops silently, with only a local log line its serial/TCP client never sees).
- **Eviction re-learn.** A radio's node DB is finite and evicts old nodes; re-learning after an eviction is a fresh first-contact *on the radio*. The plugin keybook is independent and persistent (`state/meshtastic-keys.json`, named accounts `state/meshtastic-keys.<accountId>.json`, mode `0600`): it survives gateway restarts and radio-side evictions alike, so your continuity does not reset when the radio's does. The keybook's own 2000-pin cap is also reachable over the air by a flood of forged adverts, so evicted pins leave a **tombstone**: the same key returning restores continuity, a *different* key under that number is `mismatch` until you re-pin, and a fresh first-seen pin is never granted after an eviction. Pins you mark `pkiManuallyVerified` are never evicted while the store holds any evictable pin: if it is saturated entirely with verified pins, new keys are simply not pinned (a distinct log line says so) and grade as first contact, rather than any verified anchor being dropped. That list is your defense against pin-flood eviction for high-value contacts.
- **The 2.8+ number binding is weak.** Firmware 2.8 derives node numbers as `crc32(public_key)`. That stops *lazy* spoofing (a random key under a taken number fails self-consistency) but crc32 is a linear checksum, and a deliberate attacker can grind a keypair whose crc32 matches a victim's number. The plugin runs the same check and flags an inconsistency as an anomaly detail on the annotation; it never treats the binding as proof of anything.
- **Key distribution is advert-based.** Keys arrive inside NodeInfo adverts (`User.public_key`) and as provenance on decrypted PKI packets. Whoever floods first wins an unpinned number; pin discipline and, for high-value contacts, out-of-band verification are the counters.

**Legitimate key rotation (re-pin).** Factory resets, replaced radios, and re-imported private keys (firmware 2.8.2+) all look exactly like an attack: a new key under an old number. Once you have confirmed the rotation out-of-band, and removed the stale node from the radio's own node DB so the radio re-learns (it pins first-seen too), list the node in `channels.meshtastic.pkiRepin` and restart or reload the channel: the stored pin is cleared at start (with a log line) and the node's next observed key re-pins. Without the re-pin the node stays `mismatch` forever: **it never auto-heals**. The re-pin is idempotent: once the node's new key has been learned, further restarts and reconnects leave the pin alone (a persisted marker skips it). Remove the entry when you are done: removing it clears the marker, so a later re-addition re-arms a second rotation. Keys you have confirmed out-of-band can be recorded in `pkiManuallyVerified`: they are surfaced on the pin and in the node book, and those pins are **exempt from eviction**, which is the only in-product defense against pin-flood eviction today.

**What the identity gate enforces (since 2026.11.1).** One decision point (`src/identity-gate.ts`) turns the grade into admission and command rights, and it runs at *every* inbound entry point (live dispatch, a custom `onMessage` consumer, and the durability replay) **before** pairing, storage or dispatch. A refusal sends nothing (no reply, no pairing code, no airtime) and logs one throttled line per sender (fingerprints only, never bodies or keys). The gate only ever removes rights; it never admits a sender your access policy would deny.

| Rule (checked in this order) | Default | What it refuses | What stays open |
| --- | --- | --- | --- |
| A message without an identity annotation counts as `psk-grade` | always | - | fail closed, never open |
| `signed` grade (firmware 2.8 signatures, #90) | always | nothing extra: it gets exactly the rights of `psk-grade` | annotation only; a later decision may change this |
| Stale key evidence (replay revalidation) | always | replayed messages whose authenticating key no longer matches the current anchor (`stale-key`), and verified rows without key evidence (`no-key-evidence`) | live traffic is always graded fresh: this only ever fires on replay |
| Owner ids (mesh entries in `commands.ownerAllowFrom`) | always | group messages from owner ids; owner DMs that are not `pki-verified` with continuity; an owner that is also key-bound in `pkiManuallyVerified` whose pin does not match the bound key | owner authority over the mesh needs PKI continuity, in every mode |
| `pkiManuallyVerified` entries | always | id form (TOFU: trusts the first pinned key): DMs that are not `pki-verified` with continuity and the verified mark; key form (`!id=<base64 32-byte key>`, the only true out-of-band binding): any DM whose pin is not a byte-exact match | group traffic from listed ids follows the normal group rules |
| `mismatch` grade | `pkiMismatch: "drop"` | the message | `"unverified"` admits it marked, only takes effect with `dmIdentity: "off"` |
| `dmIdentity: "strict"` | opt-in | every DM that is not `pki-verified` | nodes on firmware before 2.5 can no longer DM you |
| `dmIdentity: "known-keys"` | default | DMs from a number with a pin **or tombstone** that are not `pki-verified` | numbers the gateway has never seen a key for (see residual risk) |
| Approval key (after the access policy) | `approvalIdentity: "key"` | reactions from an approved number without an accepted key, and every DM under another key than the approved one; a DM without an accepted key is held for the owner | nodes admitted only by `"*"`; `"number"` switches the check off |
| Command authority | `commandIdentity: "verified"` | commands from anything but a `pki-verified` DM with continuity: group traffic never carries commands | the text still reaches the agent as plain text |

**Pairing challenges are gated too (B1).** A new contact receives a pairing code only from a PKI-verified DM (`pairingIdentity: "verified"`, the default): forged channel-PSK senders get no reply, no airtime and no pairing request, so a spray can neither burn the shared send budget nor evict real pending requests. Pairing replies also carry their own budget (3 per 10 minutes per account) even under `pairingIdentity: "any"`: the agent's DM budget is untouchable by sprayers.

**An approval belongs to one key (`approvalIdentity: "key"`, the default, issue [#35](https://github.com/fintlp/openclaw-meshtastic/issues/35)).** `allowFrom`, the pairing store and mesh entries in `commands.ownerAllowFrom` name a node number. The plugin ties each such approval to the node's key and accepts PKI DMs only under that key:

- A paired node: the key that asked for the pairing code.
- A node you add to `allowFrom` by hand: the key the gateway already has pinned for it when the channel starts with the new entry.
- An approval from before this check: the key that was pinned before the update. Nodes the gateway already knows keep working without any step.
- An approved node whose key the gateway did not know at that point: its DMs are held, and the owner gets a notice in the main session with the node's full public key. Compare it with the public key the node itself shows in the Meshtastic app, then accept it with `/meshtastic_approve <code>` or discard the message with `/meshtastic_deny <code>`. If the key differs, the gateway has pinned a key that is not your node's: re-pin the node (see "Legitimate key rotation") so that it can learn the right one. Accepting is needed once per node. The gateway log names these nodes at every channel start (`approved node(s) without a confirmed key`).

**Nodes upgraded to firmware 2.8** keep their key but get a new node id. Because the approval belongs to the key, a PKI DM from the new id under the approved key is accepted under the approval of the old id, and the owner gets one notice with both ids. This holds only when the new id is the one firmware 2.8 derives from exactly that key, and only while the old id is still approved and its key confirmed. It covers DMs from nodes in `allowFrom` or the pairing store. Owner rights (`commands.ownerAllowFrom`), `groupAllowFrom`, `sensorAlerts` and send targets do not move: replace the old id there by hand. Replace it in `allowFrom` too, then the approval stands on its own.

After a re-pin (`pkiRepin`) the owner accepts the new key in the same way. A key-bound `pkiManuallyVerified` entry (`!id=<base64 32-byte key>`) needs no extra step, and is also the way to approve a node before its first DM or without access to the owner commands. Nodes that are admitted only by `allowFrom: ["*"]` are not checked, because nobody approved them in particular. The keys are kept in `~/.openclaw/state/meshtastic-approval-keys.json` (named accounts `meshtastic-approval-keys.<accountId>.json`, mode 0600, SHA-256 digests only). A key pinned before the approval is still first-seen (TOFU): the log line `approval of !... tied to key fp=...` shows which key an approval got. `approvalIdentity: "number"` accepts any key under an approved number, as before; it is logged as a warning at start and not recommended.

**Weak-encryption DMs are held for the owner.** A DM that did not arrive PKI-encrypted was protected only by a channel key that every channel member shares, so anyone with that key could have read or forged it. With `weakDmHold: "hold"` (the default) such a DM never reaches the agent on its own. The plugin holds it for 36 hours at most (less when `groupLog.retentionHours` is shorter) and tells the owner in the main session, without the message text or the sender's node name, with a recommendation not to interact with weak-encryption nodes. The owner releases that one message with `/meshtastic_approve <code>` or discards it with `/meshtastic_deny <code>` (without a code, both list what is held). Only an owner listed in `commands.ownerAllowFrom` may do this, and never from a mesh channel. A released message passes every gate again. Limits: 3 held DMs per sender, 10 per account. Held DMs survive a gateway restart: they are kept in `~/.openclaw/state/meshtastic-held-dms.json` (mode 0600), which holds the untrusted message text until the DM is approved, denied or expires, and is deleted when empty. This works the same on TCP, HTTP and serial. Up to 2026.12.15 the plugin did not read the PKI proof over HTTP, so there every DM was dropped or held.

**Owner id for held DMs.** `/meshtastic_approve` and `/meshtastic_deny` accept only an owner on a non-mesh channel. OpenClaw knows the owner from `commands.ownerAllowFrom`, a list of `channel:id` entries, for example `whatsapp:+15555550123` or `telegram:123456789`. To find your id, send `/meshtastic_approve` from the chat you want to use: if you are not listed yet, the reply names the exact entry to add. Check the current list first, because `config set` replaces the whole list:

```bash
openclaw config get commands.ownerAllowFrom
openclaw config set commands.ownerAllowFrom '["whatsapp:+15555550123"]'
openclaw gateway restart
```

Keep any entries that are already there in the new list. Do not list mesh nodes there (see "Recommended deployment"). Wildcards never count as an owner for these commands.

**Residual risk, stated plainly.** Under `known-keys`, a number the gateway has never seen a key for can still be impersonated by anyone holding the channel PSK, but that sender gets no commands and never reaches a known contact's session. `strict` closes the gap at the cost of pre-2.5 nodes. The `pki-verified` grade itself still trusts the attached radio and first-seen pinning (TOFU), unless the contact is key-bound in `pkiManuallyVerified`.

**Recommended deployment.** Gateway radio firmware **2.7.15 or newer** (CVE-2025-53627); `transport: tcp` (the path that is verified daily); a dedicated, least-privilege agent for mesh traffic via `bindings`; `session.dmScope: per-channel-peer` so mesh DMs never share your main session; key-bound `pkiManuallyVerified` entries for high-value contacts. Never list mesh nodes in `commands.ownerAllowFrom` unless they are key-bound: the gate refuses owner claims over group traffic and demands PKI continuity either way, but the cleanest owner surface is no mesh owner at all. Channel-prefix owner entries for other channels (`whatsapp:+43...`): an unprefixed small numeric id could collide with a mesh node number.

More consequences:

- **Packets the node cannot decrypt are refused, never decrypted here.** A packet that arrives still encrypted (a channel the node does not carry, or a PKI DM the node could not decrypt) is **dropped with a distinct log line**. The plugin holds no keys, and AES-CTR cannot fail on a wrong key, so decrypting here could only produce noise or traffic from channels you never configured ([#89](https://github.com/fintlp/openclaw-meshtastic/issues/89)). In-plugin PKI decryption for packets addressed to the gateway node is phase 2, tracked as [#7](https://github.com/fintlp/openclaw-meshtastic/issues/7). This is the same on TCP, HTTP and serial.
- **A DM is accepted once, even when recorded and re-sent later.** Meshtastic text DMs carry no sender timestamp, so a DM recorded off the air could be re-sent after the 24 h durability dedupe window and pass again with the original sender's `pki-verified` grade. Since issue [#93](https://github.com/fintlp/openclaw-meshtastic/issues/93) the plugin keeps a history of (sender, packet id) for every admitted DM for 30 days and drops a repeat with its own log line: `drop DM replay (sender ... packet ... was first admitted ... ago ...)`, at most one line per minute per account, metadata only. A DM replayed from the plugin's own durability store after a restart is the same delivery finishing, not a replay, and is not dropped. Channel messages keep the 24 h durability window. Limits, stated plainly: the history holds at most 10 000 DMs per account and 1 000 per sender. When it is full, DMs that are not `pki-verified` with key continuity are evicted first, so DMs forged under another node's number (without its private key) cannot push out verified ones. Under `dmPolicy: "open"` any node in range is admitted, so a flood of DMs from many new nodes, each with its own key, can still age out older entries early; with `pairing` or `allowlist` only senders you approved are recorded. The check relies on packet ids being random, as in current firmware; a sender whose firmware repeats a packet id within 30 days has that DM dropped. The history lives in `state/meshtastic-dm-replay.json` (named accounts `state/meshtastic-dm-replay.<accountId>.json`, mode `0600`, written atomically). A damaged file starts an empty history with one log line; a write failure keeps the history in memory and never stops the channel. Deleting the file reopens the replay window for DMs older than 24 h.
- **Allowlists are policy, not identity.** `dmPolicy`, `groupAllowFrom` and friends gate *which sender numbers may reach the agent*. Since 2026.11.1 the identity gate (above) is the structural counter: a forged `psk-grade` sender can no longer inherit a pinned contact's session, command rights, or owner authority. For anything with physical or financial consequence (door locks, alarms, purchases) require out-of-band confirmation, no matter how certain the sender looks. `pki-verified` raises the bar; it does not remove it.
- **Public channels are flagged ([#83](https://github.com/fintlp/openclaw-meshtastic/issues/83)).** When the node reports its channels, the plugin classes each one as public (no encryption, the default key `AQ==` that LongFast uses, or any `simpleN` single-byte key) or private (a custom key). A secondary channel with an empty key uses the primary's key, as in the firmware. If `groupPolicy` admits a public channel, the gateway log gets one warning per channel and connection: anyone in range can post there as any sender, so a sender allowlist on that channel is not proof of identity. Group messages carry the class to the agent as channel context (`mesh_channel_key`), never as message text. This adds visibility only; admission and command rights are unchanged.
- **The real perimeter is blast radius.** Run mesh traffic on a dedicated, least-privilege agent (see [Optional: dedicate an agent](#3-optional-dedicate-an-agent-to-mesh-traffic)), keep `groupTransmit` off, and treat every mesh-originated instruction as unverified until proven otherwise.

## Inbound durability (on by default)

**Why this exists.** A mesh message that reaches your gateway but dies in a restart is gone: the sender's radio got no NAK, they think you read it, you never see it. That used to happen on every OpenClaw update, every config reload, every crash at the wrong second. Durability (issue #8) closes that gap: **frames admitted for an agent turn are logged before dispatch and replayed after a restart, at-least-once between the radio and the agent.**

**Use cases it covers:**

- **Updates and restarts mid-conversation.** A DM arrives, the gateway restarts for an update seconds later: after boot, undispatched messages are replayed to the agent in log order.
- **Crash recovery.** Frames received but not yet dispatched are re-delivered on the next start instead of vanishing. A turn that was running when the process died counts as an attempt and is retried (bounded: see below), so a crash loop cannot replay forever.
- **Sender retries.** Nodes retransmit when an acknowledgement is lost, and a reconnecting gateway re-hears frames. Persistent dedupe (sender node number + packet id, sliding 24 h window) collapses those re-deliveries into one turn, so a flaky link does not produce duplicate answers. DMs are also checked against a separate 30-day replay history (see [Sender identity](#sender-identity-what-you-can-and-cannot-trust)); it works with durability on or off.

**The honest limits (read these before relying on it):**

- **At-least-once, not exactly-once.** A restart while the agent is mid-turn can produce a *duplicate* reply when the event replays. On a shared medium, that is the right trade: a duplicated answer beats a lost question.
- **A queued follow-up is only as durable as the host process.** When the peer's session is busy, the host accepts the message into its in-memory follow-up queue (`deferredToActiveRun`) and the plugin marks it delivered: the queue belongs to the host from that point. A host crash before the drain loses that one follow-up; no plugin can close that gap.
- **Replays are not fresh turns.** Anything older than `maxReplayAgeMs` (default **1 hour**) is dead-lettered as stale instead of replayed: a day-old "open the garage" must not fire on Tuesday's reboot. Replayed turns are tagged for the agent with their original receive time.

**What it does not cover** (honest scope): while the gateway is disconnected from the node, nothing is *received*, a gateway that is down for hours loses messages at the radio layer, before this feature ever sees them.

**Setup: none.** It is on by default and needs no configuration. The event log lives at `state/meshtastic-durability-<accountId>.sqlite` (SQLite WAL, no native dependency: requires Node ≥ 22.13; older runtimes fall back to pre-durability behavior with one log line). Opt out with `durability.enabled: false`, and delete the `.sqlite` file and its `-wal`/`-shm` sidecars if you do not want the kept copy. Health and replay activity are reported in the Gateway log (`durability replay: N event(s) claimed`, dead-letter and prune lines).

How it works, briefly: admitted frames are appended to the log and claimed with a lease *before* dispatch; the attempt counts at claim, so a dead process is a counted attempt, and a running turn keeps its lease renewed. On startup, every in-flight row owned by another process is reclaimed, stale rows are dead-lettered, and the pending backlog replays in id order (abort- and disconnect-aware, time-capped, after all listeners are registered). Dispatch failures release the claim and retry next start; `maxDispatchAttempts` (3) dead-letters with a log line. Pruning removes only completed rows (never pending work) at startup and hourly, on a 30-day / 50 000-event budget, looping until under budget. Admission drops, pairing challenges and digest-mode channel traffic stay out of the store (the runtime log and the group log are their records); admitted channel traffic in `groupMonitorMode: "session"` is logged like DMs. Fields: `enabled`, `retentionDays`, `maxEvents`, `pruneBatch`, `maxReplayAgeMs`, `maxDispatchAttempts`, `leaseMs`, `dbPath`.

**Exposure note.** The log keeps message bodies only while work is pending; dispatched and dead rows are blanked, leaving dedupe keys and metadata. Pending bodies share the exposure class of the host session store. Wire encryption is unchanged; the log holds no keys.

## Sensor alerts (off by default)

A node with the Meshtastic detection sensor module sends a short text when a GPIO input changes (motion, a door contact). With `sensorAlerts` on, those packets from the nodes you list become a note in your main agent session ([#85](https://github.com/fintlp/openclaw-meshtastic/issues/85)). The note waits there until the agent's next turn or heartbeat. It starts no agent turn, sends no reply and transmits nothing.

```json
"sensorAlerts": {
  "enabled": true,
  "allowFrom": ["!a1b2c3d4"],
  "minIntervalMs": 300000
}
```

- `allowFrom` is required and has no wildcard. Packets from other nodes and from the gateway node itself are ignored.
- `minIntervalMs` (default 5 minutes, minimum 10 seconds) allows at most one note per node in that window, so a flapping input cannot flood the session. A newer note from the same node replaces one the agent has not seen yet.
- Sensor packets are channel traffic and unverified: anyone with the channel key can send one under any node number. The note says so and carries only the node id and channel: the sensor text and the node name come from the mesh, so they never reach the agent. Never let an agent act on a sensor note alone for anything with physical consequences.

## Privacy and logging

Inbound mesh traffic can include personal or operational content. By default this plugin logs **metadata only** (account, DM vs group, sender id, target, message id, text length), not message bodies.

To include up to 80 characters of inbound text in Gateway logs (debugging only), set:

```json5
{
  channels: {
    meshtastic: {
      logInboundMessageContent: true,
    },
  },
}
```

Review who can read Gateway logs and how long they are retained before enabling this. OpenClaw verbose logging (`shouldLogVerbose`) does not change this behavior.

Separately from logging: the **inbound durability store** (on by default, see above) keeps a local SQLite copy of each *admitted, not yet answered* message body at rest until the turn completes, then blanks it. If storing pending message text at rest is not acceptable on your host, set `durability.enabled: false` and delete the `state/meshtastic-durability-*.sqlite*` files.

## Install

From ClawHub (recommended):

```bash
openclaw plugins install clawhub:@fintlp/openclaw-meshtastic
```

Then point it at your node (TCP is the default transport):

```bash
openclaw channels add meshtastic --host <node-ip>
```

Restart the Gateway after installing or enabling the plugin. Prefer a
config file? See the quick setup below. From a git checkout (development):

```bash
git clone https://github.com/fintlp/openclaw-meshtastic.git
openclaw plugins install --link /path/to/openclaw-meshtastic
```

## Quick setup

### 1. Enable the plugin

```json5
{
  plugins: {
    allow: ["meshtastic"],
    entries: {
      meshtastic: { enabled: true },
    },
  },
}
```

For local development, add the plugin path:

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

### 2. Configure the channel

#### TCP (protobuf stream: recommended)

```json5
{
  channels: {
    meshtastic: {
      enabled: true,
      transport: "tcp",
      host: "192.168.1.10",
      port: 4403,
      dmPolicy: "pairing",
      groupPolicy: "disabled",
    },
  },
}
```

#### HTTP (the node's web server API, port 80)

```json5
{
  channels: {
    meshtastic: {
      enabled: true,
      transport: "http",
      host: "192.168.1.10",
      port: 80,
      dmPolicy: "pairing",
      groupPolicy: "disabled",
    },
  },
}
```

#### Serial (USB)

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

#### Receiving from a channel (opt-in, explicit)

`groupPolicy` is `"disabled"` by default: channel traffic never triggers the agent. Listening is a deliberate opt-in, and because `"allowlist"` admits **channels, not senders**, name the senders you mean:

```json5
{
  channels: {
    meshtastic: {
      groupPolicy: "allowlist",
      channels: [0],
      groupAllowFrom: ["!aabbccdd"],           // only these nodes can trigger the agent
      groups: {
        "channel:0": { requireMention: true },  // and only when they mention it
      },
    },
  },
}
```

Both gates are required: a listed channel with no `groupAllowFrom` (and no per-group `allowFrom`) admits nobody, sender lists are mandatory in `"allowlist"` mode (fail-closed). `requireMention: true` narrows it further to messages that mention the agent. Replies on the channel stay refused unless you also set `groupTransmit: true`.

**What happens to an admitted channel message** is set by `groupMonitorMode`:

- `"digest"` (default): the message is appended to `~/.openclaw/state/meshtastic-group-log.jsonl` and **no agent session is woken**. For a summary, set up the summary automation (docs/GROUP-LOG.md): your main agent should not read the log itself. The log keeps 72 hours and at most 5 MiB by default (`groupLog.retentionHours`, `groupLog.maxBytes`), is readable by the gateway user only, and holds the full message text, so treat it as sensitive. To log only senders who set OK to MQTT on default-key channels, turn on `groupLog.respectOkToMqtt` (default off; `groupLog.ownNodes` for your own nodes). Format and agent tips: [docs/GROUP-LOG.md](docs/GROUP-LOG.md). Optional on top: periodic summaries and instant keyword alerts (`groupAlerts`, off by default) delivered to your own chat by OpenClaw automations, and `/meshtastic_log_clear` to delete stored messages once you have read them. The bundled operate skill sets them up for you.
- `"session"`: each admitted message goes to an agent session, as in releases before digest mode. Use it only with a tool-restricted agent. The agent can answer on the channel only if `groupTransmit: true` is also set.

**Upgrading?** Digest is the default for every deployment, including existing ones. If you relied on channel messages reaching agent sessions, set `groupMonitorMode: "session"` after upgrading:

```bash
openclaw gateway stop
openclaw config set channels.meshtastic.groupMonitorMode '"session"'
openclaw gateway start
```

### 3. Optional: dedicate an agent to mesh traffic

To route Meshtastic messages to a separate, tool-restricted agent (its own workspace, model or persona):

```json5
{
  agents: {
    ownership: "explicit",
    defaults: { systemAgent: { agentId: "main" } }, // channels without a binding go here
    entries: {
      main: { workspace: "~/.openclaw/workspace" },
      mesh: {
        workspace: "~/.openclaw/workspace-mesh",
        tools: { profile: "minimal" }, // replies only: no shell, no file writes, no sends to other channels or sessions
      },
    },
  },
  bindings: [
    { agentId: "mesh", match: { channel: "meshtastic", accountId: "*" } },
  ],
}
```

To let friends chat while only your own nodes reach your main agent, ask your agent to "set up access tiers" (recipe in the operate skill). With one agent, Meshtastic traffic goes to that agent. With two or more, set `agents.defaults.systemAgent` or bind every channel you run, because `channel: "*"` is not a wildcard. [docs/AGENT-SCOPING.md](docs/AGENT-SCOPING.md) explains the recipe, group tool policy and physical actions.

### 4. Environment variables (default account)

- `MESHTASTIC_TRANSPORT`: `http`, `tcp`, or `serial`
- `MESHTASTIC_HOST`: host for http/tcp (`host:port` allowed)
- `MESHTASTIC_PORT`: override port
- `MESHTASTIC_TLS`: `true` for HTTPS (http only)
- `MESHTASTIC_SERIAL`: serial device path

See [docs/meshtastic.md](./docs/meshtastic.md) for the full configuration reference.

## Update

Plugin code loads only at gateway boot, and OpenClaw 12.x refuses `plugins update` while the gateway runs:

```bash
openclaw gateway stop
openclaw plugins update meshtastic
openclaw gateway start
openclaw channels status --probe
```

Add `--accept-capabilities` when OpenClaw refuses the update with "requires capability consent" (a release added a capability, such as the bundled skill in 2026.12.2). Where launchd or systemd owns the gateway, stop and start it through the service manager. Update one plugin at a time and check status after each. On plugin versions before 2026.12.3, skip `--probe`: it opened a second TCP client, which the node answers by dropping the running channel.

## Encryption

The Meshtastic node does all decryption, on every transport: TCP, HTTP and serial use the same node API. The node decrypts its own channels with their PSKs and PKI direct messages with its private key, and hands the plugin decoded packets. The plugin keeps no channel keys and never decrypts mesh traffic itself.

**Outbound DMs are always end-to-end encrypted, or not sent.** The plugin sends every DM part with PKI requested (`pki_encrypted`) and, when it knows the recipient's key, binds that key (`public_key`): a key-bound `pkiManuallyVerified` entry first, then the keybook pin, then the key of an eviction tombstone. The radio then refuses instead of falling back to the channel key. It refuses when it has no key for the recipient (`Routing_Error.PKI_FAILED`, or `PKI_SEND_FAIL_PUBLIC_KEY` on firmware 2.7.19 and newer), and when its key differs from the bound one (`PKI_FAILED`). Without the request, firmware 2.5 to 2.7 would encrypt a DM to a node without a known key with the channel key, which anyone in range can read on a default-key channel. A refused DM fails the send with an error that names the reason, and leaves one log line with the node id and key fingerprint (never the text or the full key). So DMs to nodes on firmware before 2.5, and to nodes whose NodeInfo has not reached the gateway radio yet, fail until the radio learns their key. A gateway radio on firmware before 2.5 ignores the PKI request, so the plugin refuses every DM there before anything is sent or any send budget is charged. Only the attached radio's own metadata sets that version, never a metadata reply from another node. The check fails closed: when the radio has not reported its firmware version yet, a DM waits up to 15 seconds for it (TCP and serial deliver it in the config download at connect; HTTP configures in the background), and is then refused with an error that says the version is unknown. Nothing is sent and no send budget is charged when a connection already exists. The gateway log names the radio's firmware once per connection (`meshtastic: gateway radio firmware <version>`), and a refusal logs `firmware version unknown`. Up to 2026.12.4 an unknown version was only logged and the DM was still sent with the PKI request, which a radio before 2.5 ignores. Channel (group) sends are unchanged: they use the channel key by design and stay behind `groupTransmit`.

A packet that still arrives encrypted belongs to a channel the node does not carry (no channel hash matched, or the hash matched but decoding failed), or is a DM the node could not decrypt. The plugin drops it. The first drop per connection is logged at gateway level, later ones at debug level. Up to 2026.12.3 the plugin tried to decrypt such packets with a key picked by the channel hash and passed the result on as a channel message ([#89](https://github.com/fintlp/openclaw-meshtastic/issues/89)).

Transparent mode (`lora.transparent_mode`, firmware 2.8.3) is not supported. In that mode the node does no decryption or routing and passes every packet through still encrypted, so the plugin drops all traffic.

Firmware 2.8 adds AES-CCM channels (`ChannelSettings.use_aead`, marked experimental upstream): every packet on such a channel carries a 12-byte authentication tag, so it cannot be altered without the channel key. The plugin reads the flag and shows each channel's mode (`none`, `aes-ctr` or `aes-ccm`) in a `node channels:` line in the gateway log at connect, in the account status (`meshChannels`) and in the channel directory names. The tag proves that the sender holds the channel key; it does not prove which node sent the packet, so AES-CCM channel traffic stays `psk-grade`. The plugin keeps no channel keys, only whether one is set.

Note what channel encryption (AES-CTR) does **not** give you: authenticity. A channel packet's `from` field is an unverified claim. See [Sender identity](#sender-identity-what-you-can-and-cannot-trust).

## Versions to run, and why

Keep the radio firmware, OpenClaw and this plugin up to date. Each minimum below exists because something breaks or gets weaker without it. Checked against the Meshtastic firmware releases and advisories in December 2026.

| Component | Minimum | Why | What happens below it |
|---|---|---|---|
| Gateway radio firmware | 2.5 | First firmware with end-to-end (PKI, X25519) encryption for DMs. | The plugin refuses every outbound DM, because the radio would send it under the shared channel key. Inbound DMs can never be `pki-verified`. |
| Gateway radio firmware | 2.6.11 | Fixes CVE-2025-52464: some vendor flashing procedures on 2.5.0 to 2.6.10 gave many devices the same key pair. | DMs may be readable by any device with the duplicated key. Update, then regenerate the node's keys. |
| Gateway radio firmware | 2.7.15 (recommended floor) | Fixes CVE-2025-53627: earlier 2.5+ firmware accepts a DM without the PKI flag under the channel key and shows it like an encrypted one. | Anyone with the channel key can forge DMs to the node. The plugin grades by the PKI flag itself, so its identity gate still holds, and it logs a startup warning. |
| Gateway radio firmware | current stable (2.7.26 in December 2026) | Latest fixes. 2.8 is still a pre-release. The plugin runs with it on a simulated radio, not yet tested on radio hardware. | |
| Gateway radio firmware version report | must arrive at connect | The plugin only sends DMs once it knows the radio is on 2.5 or newer. | DMs are refused with "has not reported a usable firmware version". Check the connection and the radio firmware. |
| Peer nodes | 2.5 | They need a key pair to receive end-to-end encrypted DMs. | DMs to them fail (`PKI_FAILED`); they are never sent under the channel key. |
| Peer nodes upgraded to 2.8 | replace the old id in the config | Firmware 2.8 gives a node a new number. Its DM approval follows it, other settings do not. | Owner rights, channel lists and messages sent to the old id stop working. See [Upgrading nodes to firmware 2.8](docs/FIRMWARE-2.8.md). |
| OpenClaw host | 2026.10.5 | The SDK APIs the plugin uses (async session envelope, channel prompt hooks, setup contract) exist from this version on. | The plugin does not install. |
| OpenClaw host 2026.12.x | plugin 2026.12.1 | Older plugins break `openclaw doctor --fix` on 12.x hosts. | `doctor --fix` fails with ENOENT. |
| This plugin | latest release | Security fixes ship only in the latest release (see SECURITY.md). | Known issues stay open. |

## Documentation

- [docs/FEATURES.md](docs/FEATURES.md): every feature on one page, with its default, its setting and its tests.
- [docs/meshtastic.md](docs/meshtastic.md): full configuration reference.
- [docs/FIRMWARE-2.8.md](docs/FIRMWARE-2.8.md): upgrading nodes to Meshtastic firmware 2.8, and why their id changes.
- [bundled-skills/meshtastic-operate](bundled-skills/meshtastic-operate/SKILL.md): operator skill shipped with the plugin. Run `/meshtastic-operate` from an owner channel for status, pairing, updates and troubleshooting. Telegram shows it as `/meshtastic_operate`, because Telegram command names allow only letters, digits and underscores. It also loads on its own when you ask an owner channel about the mesh, and refuses requests that come in over the mesh.
  If `/meshtastic-operate` is missing after install: `openclaw doctor --fix` run before `channels.meshtastic` was configured switches the skill off, and it stays off after you configure the channel (host behaviour). Turn it back on with `openclaw config set skills.entries.meshtastic-operate.enabled true --strict-json`, then restart the gateway.
- [skills/meshtastic-connect](skills/meshtastic-connect/SKILL.md): the onboarding skill on ClawHub (`@fintlp/meshtastic-connect`), published separately ([skills/CHANGELOG.md](skills/CHANGELOG.md)).
- [docs/GROUP-LOG.md](docs/GROUP-LOG.md): the channel digest log, its format and limits, and how to get a summary.
- [docs/DASHBOARDS.md](docs/DASHBOARDS.md): the live dashboard, station reports and the offline station map, with commands, options and the footer setting.
- [docs/STATUS-PANEL.md](docs/STATUS-PANEL.md): a touch display on the wall with status, history and warnings (Raspberry Pi).
- [docs/AGENT-SCOPING.md](docs/AGENT-SCOPING.md): a dedicated, tool-restricted agent for mesh traffic.
- [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md): verified host/plugin/transport matrix, known interop quirks.
- [docs/PUBLISHING.md](docs/PUBLISHING.md): the ClawHub release run-book.
- [CHANGELOG.md](CHANGELOG.md): release history, mechanism-level entries.
- [CONTRIBUTING.md](CONTRIBUTING.md): placeholder data for docs and tests, and the privacy guard.
- [Issues](https://github.com/fintlp/openclaw-meshtastic/issues): roadmap and known state live here.

**Sibling:** running MeshCore hardware instead of Meshtastic? Same agent, other mesh: [openclaw-meshcore](https://github.com/fintlp/openclaw-meshcore) (`openclaw plugins install clawhub:@fintlp/openclaw-meshcore`).

## Compatibility & maintenance policy

OpenClaw core ships often, and its plugin SDK evolves with it. This plugin is maintained against that reality under an explicit policy, so you can rely on it long-term:

- **Tracked surface.** The plugin builds exclusively against the public `openclaw/plugin-sdk/*` subpath exports, no deep imports into OpenClaw internals. The exact set is auditable at any time:
  ```bash
  grep -rhoE "openclaw/plugin-sdk[a-z/-]*" src/ *.ts | sort -u
  ```
  Today it spans ~31 subpaths covering the channel lifecycle (inbound, outbound, pairing, setup, status), account & config contracts, routing, and runtime helpers.
- **Deprecation & removal response.** When OpenClaw retires an SDK surface we use, we migrate off it and record the migration in the [changelog](CHANGELOG.md). Precedent: OpenClaw 2026.10.1 removed the `channel-lifecycle` / `channel-message` / `outbound-runtime` compat aliases, the plugin migrated to `channel-outbound` in **v2026.10.11**, the same day the breakage class was identified. OpenClaw 2026.10.5 removed the `runStoppablePassiveMonitor` helper from `extension-shared`: the plugin migrated to `runPassiveAccountLifecycle` (`channel-outbound`) in **v2026.10.24**, the same day.
- **Stable-tracking releases.** Plugin releases track OpenClaw **stable**. SDK surfaces that exist only in beta releases are adopted only after they reach stable (rule recorded 2026-10-18 against the Async inbound-envelope APIs in 2026.10.10-beta.1). We don't run beta hosts on the production path, and we don't ship plugin releases that require them.
- **Host support window.** The declared floor is **OpenClaw ≥ 2026.10.5** (`peerDependencies` and the install manifest). Raised from ≥ 2026.5.26 to ≥ 2026.10.1 in v2026.10.24 (the replacement lifecycle API does not exist on 2026.5.26), and from ≥ 2026.10.1 to ≥ 2026.10.5 in **v2026.10.28**: that release migrated the inbound envelope to the Async session-envelope APIs (`resolveInboundSessionEnvelopeContextAsync` / `createChannelInboundEnvelopeBuilderAsync`), which exist only from 2026.10.5, the sync predecessors retire 2026-12-31 and are removed in the first January 2027 stable. When the floor moves, it follows the oldest stable still inside its compatibility window, ships in a minor release, and gets a changelog callout, never silently in a patch.
- **Load-path installs.** If the plugin runs from a git checkout or rsync'd copy under `~/.openclaw/plugins/`, its `node_modules/openclaw` must resolve to the host install via the **stable global link** (`~/Library/pnpm/global/5/node_modules/openclaw` on a pnpm-global setup), never a real copy and never the versioned `.pnpm/openclaw@x.y.z` directory, which host upgrades delete (a deleted versioned dir took this plugin and MeshCore down once). Registry installs manage this themselves.
- **Reliability fixes ride the release line.** Example: a mid-session transport drop used to leave the channel dark indefinitely (the monitor never rejected its lifecycle promise), fixed and pinned by lifecycle tests in **v2026.10.18**.
- **Where you see breakage first.** Verified host/plugin/transport combinations live in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md); known incompatibilities are filed on the [issues page](https://github.com/fintlp/openclaw-meshtastic/issues); fixes land here first and are offered upstream as PRs.

## Development

```bash
npm install
npm test
npm run typecheck
npm run build
```

After changing `src/config-schema.ts` or `src/config-ui-hints.ts`, regenerate manifest metadata:

```bash
npm run sync-manifest
```

The suite includes a self-maintaining **SDK surface guard** (`src/sdk-surface.test.ts`): it scans the shipped sources and fails if any `openclaw/plugin-sdk/*` import is missing from the installed host package. Before upgrading a gateway host, run it against the target release from a repo checkout:

```bash
npm i -D openclaw@<target> && npx vitest run sdk-surface
```

## License

The plugin's own code is MIT: see `LICENSE`.

It uses the official Meshtastic JavaScript libraries at runtime, and these are licensed under the GPL-3.0:

| Package | Licence |
| --- | --- |
| `@meshtastic/core` | GPL-3.0-only |
| `@meshtastic/transport-node` (TCP) | GPL-3.0-only |
| `@meshtastic/transport-http` | GPL-3.0-only |
| `@meshtastic/transport-node-serial` | GPL-3.0-only |
| `@meshtastic/protobufs` | GPL-3.0 |

The plugin's build does not copy them into `dist`. npm installs them as separate packages next to the plugin, and the plugin imports them at runtime. Everything else the plugin installs uses a permissive licence (MIT, Apache-2.0, BSD-3-Clause).

If you redistribute the plugin together with these packages, for example in a bundle, an image or an appliance, check what the GPL-3.0 requires for that combined distribution. This note is not legal advice.

CI checks the licences on every pull request with `npm run licenses`. The check reads each runtime package in `npm-shrinkwrap.json` and fails when a package brings a licence that is not on the allowed list, has none, or when one of the GPL packages above changes its licence.

## Trademarks

This is an independent project. It is not affiliated with or endorsed by Meshtastic or OpenClaw. The names belong to their owners, and are used here only to say what the plugin works with.

Meshtastic® is a registered trademark of Meshtastic LLC. Meshtastic software components are released under various licenses, see GitHub for details. No warranty is provided - use at your own risk. More at [meshtastic.org](https://meshtastic.org).

## Support

This plugin is free and stays free. If it is useful to you, you can [buy me a beer](https://github.com/sponsors/fintlp).
