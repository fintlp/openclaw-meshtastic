# Security Policy

## Supported versions

This plugin uses date-based versioning (`2026.M.P`), and security fixes ship
on the latest release line. Only the newest release (the `latest` tag on
ClawHub) receives fixes: older releases are not patched individually. Please
upgrade before reporting issues against old versions.

| Version | Supported |
| --- | --- |
| Latest release | ✅ |
| Older releases | ❌ |

## Reporting a vulnerability

Please report vulnerabilities **privately** via GitHub's private vulnerability
reporting:

- This repository → **Security** tab → **Advisories** → **Report a vulnerability**
- Direct link: <https://github.com/fintlp/openclaw-meshtastic/security/advisories/new>

Please **do not open a public issue** for a vulnerability.

Helpful details to include:

- The plugin version you tested, and the OpenClaw host version.
- Steps to reproduce, or a proof of concept.
- The impact you see: in particular, what an attacker could make the agent
  or the node *do*.
- Whether triggering the issue requires radio access (being in LoRa range) or
  can be done remotely through the host.

What to expect:

- **Acknowledgment within 72 hours.**
- An assessment and a fix plan after triage. We practice coordinated
  disclosure: we agree on a public-advisory date with you once a fix is
  available, and we credit reporters in the advisory (unless you prefer
  otherwise).

If private reporting is unavailable for some reason, open a public issue that
says only that you would like a private contact, no technical details.

## Scope

In scope:

- This plugin's code: the outbound send path (including the group-transmit
  guard), inbound message handling, pairing and
  allowlist enforcement, group policy, and config validation.
- The release metadata and publish flow described in
  [docs/PUBLISHING.md](docs/PUBLISHING.md).

Out of scope:

- **OpenClaw core / the Gateway host**: please report to the OpenClaw project.
- **Radio firmware and the Meshtastic protocol itself**: for protocol issues,
  the [Meshtastic project](https://github.com/meshtastic) is the right place.
  This includes the node's client API: on ESP32 boards TCP port 4403 has no
  authentication, so anyone on the same network can read decrypted traffic and
  reconfigure the node. Isolate the node on the network, and consider managed
  mode (`security.is_managed` with an `admin_key`), which stops local API
  clients from changing the node's config. See the README section "Network
  exposure".
- **Third-party dependencies** (for example `@meshtastic/core`): please
  report those upstream. We still want to hear about them when they affect
  this plugin.

## Security design

This plugin can, in principle, transmit, so the guardrails are structural
rather than instructional:

- **Group transmission is default-deny, in code.** On `main` (and in releases
  after 2026.10.21), the outbound send path refuses every channel- or
  broadcast-addressed message unless you explicitly set
  `channels.meshtastic.groupTransmit: true`. Automated tests pin both the
  refusal and the opt-in. On v2026.10.21 and earlier, channel transmission is
  possible whenever group policy allows it: upgrade, or keep
  `groupPolicy: "allowlist"` with an empty allowlist.
- **Inbound group traffic is default-deny** (releases after 2026.10.25):
  `groupPolicy: "disabled"` by default: channel messages never trigger an agent
  session until you opt in. Opting in is explicit and two-part: `"allowlist"`
  with the channels you list (`channels` / `groups` keys), **plus**
  `groupAllowFrom` (or a per-group `allowFrom`) to name the senders and
  `requireMention: true` to require a mention. Both gates are enforced:
  a listed channel with no sender list admits **nobody** (fail-closed since
  2026.10.27). Releases up to 2026.10.25 were permissive here: a listed
  channel with no sender list anywhere admitted every sender on it (the
  `channelAllowlistedWithoutSenderFilter` → `open` fallback); that fallback
  is gone, pinned by tests.
  `groupTransmit: false` governs the OUTBOUND direction only: it does not stop
  inbound channel messages from triggering the agent.
- **Hidden characters never reach the agent (since 2026.12.10).** Every inbound
  text, DM or channel, live or replayed, is cleaned once before the command
  check, the durability row, the held-DM store and the agent turn: C0/C1
  controls (except tab and line feed), bidi controls, zero-width characters,
  Unicode tag characters and stray variation selectors are removed. These can
  hide instructions that a model reads but a person never sees, or reverse the
  order a person reads. Visible text in every script, line breaks and emoji
  stay as they are. A text that holds nothing else is dropped. This is not a
  filter for hostile wording: a plainly written injection still arrives, so
  the agent's tool policy (docs/AGENT-SCOPING.md) stays the real guard.
- **HTTP replies from the node have a size limit (since 2026.12.11).** With
  the HTTP transport, each `/api/v1/fromradio` reply is read in chunks and
  refused once it passes 1 MiB (or when its Content-Length already says so),
  so a faulty or fake host at the configured address cannot fill the gateway's
  memory with one endless reply. Earlier releases read the whole reply with no
  limit; only the 7 s read timeout bounded it. TCP and serial are not affected.
- **Group tool restrictions remain additive (2026.11.2, MCP05 / #40):**
  `groups.<id>.toolsBySender` accepts deny-only rules and adds them to the
  group-wide `tools` baseline; wildcard and exact-group maps both apply. Sender
  allow/alsoAllow fields are rejected instead of replacing a group deny. Mesh
  group sender numbers are still claims, so security-critical denies belong in
  group-wide policy or on a dedicated least-privilege agent.
- **Protected groups keep their policy-bearing session scope (2026.11.2):**
  when group-wide or sender tool policy applies, `groupScope: "main"` is refused
  before durability intake or dispatch because it strips the group id the host
  needs for policy resolution. Use `per-group` globally or in the effective
  binding; protected replays terminate as `group-scope-main`.
- **Command suppression precedes mention evaluation (2026.11.2):** under the
  default verified command-identity gate, an allowlisted group sender cannot
  use a recognized slash command to bypass `requireMention`. Mentioned text is
  dispatched without command authority; verified DMs and the explicit legacy
  `commandIdentity: "policy"` mode retain their documented behavior.
- **Reserved broadcast addresses are refused unconditionally** (releases after
  2026.10.24): the send path refuses the reserved broadcast node number in
  every accepted form (`4294967295`, `node:4294967295`, `!ffffffff` any
  case, with or without the `meshtastic:` prefix) and the `^all` broadcast
  alias: regardless of `groupTransmit`. These reach every node in range
  with no channel scoping, so no config flag lifts the refusal; automated
  tests pin every form under both flag states.
- **Sender identity is enforced at intake, not merely graded** (releases after
  2026.10.35, issue #33 / ClawScan MCP07): one identity gate decides admission
  and command rights from the sender-identity grade, the keybook and config,
  and it runs before pairing, storage and dispatch on every inbound path
  (live, custom `onMessage` consumers, and durability replay). Defaults:
  a DM from a keybook-anchored number (pin or tombstone) must be
  `pki-verified` (`dmIdentity: "known-keys"`); commands run only from a
  `pki-verified` DM with key continuity (`commandIdentity: "verified"`, group
  traffic never commands); key mismatches are dropped (`pkiMismatch: "drop"`);
  mesh entries in `commands.ownerAllowFrom` always require PKI continuity and
  never apply to group traffic; key-bound `pkiManuallyVerified` entries
  (`!id=<base64 32-byte key>`) are enforced in every mode. A refusal sends
  nothing, no reply, no pairing code, no airtime. Residual risk: a
  never-anchored number can still be impersonated under `known-keys` (but
  with no commands and no known-contact session): `dmIdentity: "strict"`
  closes that gap, and the grade itself still trusts the attached radio and
  first-seen pinning unless a contact is key-bound.
- **A DM approval is tied to the node's key (issue #35).** `allowFrom`, the
  pairing store and mesh owner entries name a node number. With
  `approvalIdentity: "key"` (the default) each approval is valid for one key:
  the key that asked for the pairing code, the key pinned before the approval
  (or before the update that brought this check), or the key the owner accepted
  with `/meshtastic_approve` from a non-mesh channel. A DM from an approved
  number without an accepted key is held, a DM under another key is dropped,
  and a key learned later never becomes the accepted one by itself. A damaged
  key file makes approvals wait for the owner instead of opening them.
  A node that firmware 2.8 gave a new number keeps its approval: a PKI DM is
  accepted under the old one when it is authenticated with exactly the
  approved key and its number is the one 2.8 derives from that key. The full
  key decides, never the number. Owner rights do not move, and the owner is
  told once per node.
  Residual risk: a key pinned before the approval is first-seen (TOFU); use a
  key-bound `pkiManuallyVerified` entry for high-value contacts. Channel
  traffic carries no key, so `groupAllowFrom` stays a list of claims.
- **Firmware 2.8 packet signatures are shown, never trusted for rights**
  (#90): a broadcast the attached radio reports as XEdDSA-signed, whose key
  is the keybook pin, is annotated `signed`, without a key fingerprint (the
  radio does not report which key it verified with). The identity gate treats it
  exactly like `psk-grade`, and a signature whose key conflicts with the pin
  is not shown as signed. The bundled protobufs do not know the field yet, so
  it is read from the raw packet's unknown fields; malformed data reads as
  unsigned. The list of senders whose key conflicts with the pin is capped
  at 20,000 per account. Past the cap it fails closed: no sender on that
  account is shown as signed, stored annotations included, until the
  Gateway restarts, and one log line says so. A stranger who sends adverts
  for tens of thousands of made-up nodes can force this. It only removes the
  display label and grants nothing; restart the Gateway to reset it.
- **Cautious access defaults:** `dmPolicy: "pairing"` (every new contact needs
  your approval) and `groupPolicy: "disabled"` (channel traffic never triggers
  the agent until you opt in).
- **Per-producing-session outbound flood containment:** `sessionSendRateLimit` runs inside the low-level send path after final production chunking and trimmed UTF-8 byte measurement, before device I/O and before the unchanged account/class guard. Defaults are 10 DM packets plus 2210 bytes per resolved account + producing session per 10 minutes, and 3 group packets plus 2210 bytes (two-packet group replies remain possible). Named accounts inherit the root object, while partial account overrides deep-merge field-by-field; only explicit `enabled: true` reverses a root opt-out. Group classification uses the normalized target. Synchronous admission charging is not refunded after later delivery failure; excess throws a typed `retryAfterMs` error with exactly one metadata-only plugin warning (the host `onError` may additionally log it) and is never queued. Fanout from one key shares one budget, so `dmScope: "main"` can be a tighter shared DM cap. Oversized single sends must be split or tuned because waiting alone will not admit them. Missing, empty, and whitespace-only keys are account-only. On 2026.10.5, host-driven adapter sends without a producing key are account-only, but plugin auto-replies still carry the route key and remain session-limited. Disabling this layer never affects account DM/group budgets or `groupTransmit`/reserved-broadcast refusals. State resets on restart. No global message hooks are registered, so Telegram preview gates and legacy auto-reply cancellation cannot be changed by this feature.
- **Airtime budget:** `airtimeBudget` (default on, 9% of a rolling hour) charges every sent packet its LoRa time on air, computed from the node's reported radio settings with the Semtech formula and a conservative 40-byte overhead, and refuses a message whole, before any frame airs, when the bot would exceed the budget. EU868 allows 10% for all node traffic; the remaining 1% stays free for the node's own traffic. Charges persist in `~/.openclaw/state/meshtastic-airtime-<account>.json` (mode 0600, timestamps and milliseconds only, no message data), so restarts do not reset it; a failed write is logged and the in-memory budget still applies. With it on, the default DM `sendRateLimit.maxSends` is derived from it (full-size packets that fit its share of the window). Two measured guards use the node's own telemetry while it is under 5 minutes old: `nodeCeilingPercent` (default 10) refuses when the node's measured TX share of the last hour would pass it, and `busyChannelPercent` (default 25, 0 = off) refuses while channel utilization is at or above it. Only telemetry from the node's own number counts, so another node cannot open or close these guards. All three values may be raised up to 100 (other regions, licensed operation); that is an operator decision and a security change, because it lets a misbehaving session use far more airtime.
- **Inbound turn budget:** `inboundTurnBudget` (default on, derived from the airtime budget: per sender the `sessionSendRateLimit` packet count, per account the effective `sendRateLimit` packet count, each over its window; explicit values can only tighten it) caps how many agent turns mesh traffic can start. It runs after admission and before routing and durability intake, on live traffic only, and drops excess messages silently on the air with one log line per sender and window. It bounds model cost and agent load from a flooding paired node or a spoofed node number; it is not an identity control.
- **DM replay history (issue #93):** every admitted DM is remembered by
  (sender, packet id) for 30 days, and a repeat is dropped with a distinct,
  throttled log line, so a recorded PKI DM re-sent on air after the 24 h
  durability dedupe window no longer passes with the original sender's
  identity. Replays from the plugin's own durability store are exempt.
  Channel messages keep the 24 h window. Bounded at 10 000 DMs per account and
  1 000 per sender; DMs that are not `pki-verified` with key continuity are
  evicted first, so DMs forged under another node's number cannot evict
  verified entries. Under `dmPolicy: "open"` a flood from many new nodes,
  each with its own key, can still age out older entries early.
- **Metadata-only logging by default:** inbound message bodies are not logged
  unless `logInboundMessageContent: true` is set deliberately.

See the README's "Safety by default" section for the full story and the
airtime rationale.

### Weak-encryption DMs

A DM that did not arrive PKI-encrypted was protected only by a channel key
that every channel member shares, and its sender number is not proven. With
`weakDmHold: "hold"` (the default) such a DM is held for at most 36 hours
(less when `groupLog.retentionHours` is shorter) instead of reaching the
agent. Held DMs are stored in `~/.openclaw/state/meshtastic-held-dms.json`
(mode 0600, atomic writes) so they survive a restart. That file contains
untrusted mesh text: an entry is removed when it is approved, denied or
expires, the file is deleted when empty, and entries that do not parse or
whose sender does not match are ignored on load. The owner is told in the main session
with the node id, the identity grade and a short code, never the message text
or the node name (both are sender-controlled). Only an owner listed in
`commands.ownerAllowFrom`, on a non-mesh channel, can release that one message
(`/meshtastic_approve <code>`) or discard it (`/meshtastic_deny <code>`). A
released message passes the identity gate, the access policy and the budgets
again. Holds are capped at 3 per sender and 10 per account.

### Data at rest

The inbound durability log (default on) stores admitted message bodies in
`state/meshtastic-durability-<accountId>.sqlite` only while work is pending.
Dispatched and dead-lettered rows are blanked in place (SQLite `secure_delete`
plus an hourly WAL truncate checkpoint), leaving dedupe keys and metadata on a
30-day / 50 000-event pruning budget. Set `durability.enabled: false` to opt
out, and delete the `.sqlite` file and its `-wal`/`-shm` sidecars to remove
any kept copy.

What is stored where (paths under `~/.openclaw`):

| Data | Where | Holds message text? | How long |
|---|---|---|---|
| Direct messages the agent handled | OpenClaw session store, `agents/<agentId>/agent/openclaw-agent.sqlite`, archives in `agents/<agentId>/sessions/` | Yes, full text and the agent's replies | Host policy `session.maintenance`: DM sessions are archived after 30 days idle by default and archives are kept until disk-budget cleanup. Not controlled by this plugin. |
| Pending inbound messages | `state/meshtastic-durability-<accountId>.sqlite` (plus `-wal`/`-shm`) | Only until the turn completes, then blanked | Metadata 30 days / 50 000 events. File mode is not set by the plugin (your umask). |
| Group log (digest mode, opt-in) | `state/meshtastic-group-log.jsonl` | Yes, full channel text | `groupLog.retentionHours` (72) and `groupLog.maxBytes` (5 MiB). Mode 0600. Optional: on default-key channels only senders who set OK to MQTT (`groupLog.respectOkToMqtt`, default off). See [docs/GROUP-LOG.md](docs/GROUP-LOG.md). |
| Keyword alert feed (opt-in) | `state/meshtastic-group-alerts.jsonl` (mode 0600) | Yes, the matching channel texts | Deleted at 256 KiB, when its oldest entry passes `groupLog.retentionHours`, and by `/meshtastic_log_clear`. See [docs/GROUP-LOG.md](docs/GROUP-LOG.md). |
| Gateway log | OpenClaw log files | No by default; up to 80 characters per message with `logInboundMessageContent: true` | Host log rotation |
| Pairing requests and approved senders | `state/openclaw.sqlite` (host) | No | Until removed |
| DM replay history | `state/meshtastic-dm-replay.json`, named accounts `state/meshtastic-dm-replay.<accountId>.json` (mode 0600) | No: sender id, packet id and time of each admitted DM | 30 days, at most 10 000 entries per account |
| Approval keys | `state/meshtastic-approval-keys*.json` (mode 0600) | No: node number and SHA-256 of the accepted key | Until the node is paired or re-pinned again |
| Node book and key book | `state/meshtastic-nodes*.json`, `state/meshtastic-keys*.json` (mode 0600) | No | Capped, see README |

The model provider also receives every message the agent handles, under its own retention terms. An agent with file or memory tools can copy content elsewhere; that is outside the plugin's control.

Hardening pointers:

- Leave `groupTransmit` unset (or `false`) unless you have a specific reason
  for the agent to speak on a channel.
- Keep `dmPolicy: "pairing"` (or an explicit `allowFrom` list).
- Give your agent a standing instruction to never speak on mesh channels
  unprompted: belt and suspenders on top of the code guard.
- Advertise only a GPS position you are comfortable sharing with every node in
  range.
