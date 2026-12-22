# Radio test runbook (openclaw-meshtastic)

This harness checks the plugin on real radios before a release. A test peer
(one of your own Meshtastic nodes) sends short DMs to the gateway's radio. The
harness then reads the answer on air, through the peer's radio, and in
gateway.log, read-only.

The same harness, with MeshCore cases, lives in openclaw-meshcore under
`radio-tests/`. Run one suite at a time.

## What it does and what it never does

It does:

- talk to the test peer only (TCP 4403 or USB serial), with the same
  `@meshtastic/core` stack the plugin uses
- send DMs from the peer to the gateway radio, nothing else. Every test DM goes
  out with hop limit 0 and no ACK request, so nodes in range hear it but never
  relay it
- read gateway.log, the plugin's key book and its airtime ledger, read-only
- write its own files under `~/openclaw-radio-tests/` (report, peer airtime
  ledger, replay ledger)

It never:

- opens the gateway's own radios. Before connecting, the peer address is
  checked against the gateway radio addresses in the config, and after
  connecting the peer's node number is checked against the gateway's
- opens port 18789 itself (it asks for the read-only dashboard feed with
  `openclaw gateway call`, as you would), starts a gateway, edits config, state or LaunchAgents
- sends to a channel, a broadcast address or any node other than the gateway
  radio
- sends more than 60 s of peer airtime per run or 120 s per hour (3.3 % of the
  EU868 10 % sub-band). A send that would pass a cap is refused before it
  reaches the radio, and the run stops
- keeps going when the gateway looks unwell. Between cases it stops on an
  uncaught-exception or crash line in gateway.log, a changed gateway process
  id, or a peer airUtilTx over 5 %

Every case that needs the agent costs one normal agent turn.

## Hardware

| Role | Node | Connection |
| --- | --- | --- |
| Gateway radio (never opened by the harness) | your gateway node, for example 192.0.2.10 | TCP 4403, used by the gateway |
| Test peer | one of your own Meshtastic nodes | WiFi TCP 4403 or USB serial to the gateway host |

The test peer needs:

- region EU_868 and the same primary channel as the gateway radio (the default
  LongFast works)
- ham (licensed) mode off
- no phone app connected while tests run. The node serves one API client at a
  time
- to have heard the gateway's NodeInfo, so it holds the gateway's public key.
  Preflight checks this
- to be paired with the gateway once (see below)

Firmware 2.7 or 2.8 both work. The weak-DM case builds its channel-key DM
itself, so it does not depend on the firmware's fallback behaviour.
Gateway radio firmware 2.7.15 and later (CVE-2025-53627 fix) rejects such a
DM itself ("Rejecting legacy DM"), so it never reaches the plugin. Set
`gateway.firmware` (for example "2.7.26") in your config and the weak-DM case
reads "no trace, no reply" as that firmware rejection instead of INCONCLUSIVE.

## One-time setup on the gateway host

Run these as the macOS or Linux user that runs the OpenClaw gateway. The clone has its own node_modules and does not
touch the global OpenClaw install.

```
mkdir -p ~/openclaw-radio-tests
```

```
cd ~/openclaw-radio-tests
```

```
git clone https://github.com/fintlp/openclaw-meshtastic.git
```

```
cd ~/openclaw-radio-tests/openclaw-meshtastic
```

```
npm ci
```

```
cp radio-tests/meshtastic.config.example.json ~/openclaw-radio-tests/meshtastic.json
```

Then edit `~/openclaw-radio-tests/meshtastic.json`:

- `gateway.nodeId`: the gateway radio's node id, as `!` plus 8 hex digits
  (the Meshtastic app shows it in the node list)
- `gateway.host`: the gateway radio's address. Add any other gateway radio
  (the MeshCore one) to `forbidden.hosts`
- `peer`: the test peer's address, or `"transport": "serial"` with
  `"serialPath"`. Put the USB ports of any gateway radio into
  `forbidden.serialPaths`
- `gateway.logFile`: the file the gateway LaunchAgent writes. To find it:

```
plutil -p ~/Library/LaunchAgents/ai.openclaw.gateway.plist
```

  and use the `StandardOutPath` value.

Pair the test peer once. Run the harness (next section). The first DM gets a
pairing code, which shows in gateway.log and in:

```
openclaw pairing list meshtastic
```

Approve it with:

```
openclaw pairing approve meshtastic CODE
```

## Each run

Always start with a dry run. It connects to the peer, runs preflight,
radio-health, heard-stamps and dashboard-feed, and transmits nothing:

```
cd ~/openclaw-radio-tests/openclaw-meshtastic
```

```
npx tsx radio-tests/meshtastic/run.ts --config ~/openclaw-radio-tests/meshtastic.json --dry-run
```

Then the full run (about 15 to 20 minutes, most of it waiting):

```
npx tsx radio-tests/meshtastic/run.ts --config ~/openclaw-radio-tests/meshtastic.json
```

Run it again the next day. The replay-24h case replays a DM recorded at least
24.5 hours earlier, which is the only way to check the 24 h replay window on
air.

Ctrl-C stops the run. It finishes the current wait and sends nothing more.

The tests call the OpenClaw that is installed on the host, never the copy in the
clone's `node_modules`, also when started with `npx`. Set `openclawBin` in the
config to a full path if `openclaw` is not in your PATH.

Opt-in groups, added with `--with`:

- `cli`: two operator DMs through `openclaw message send` (to the peer, and
  to an unused node number that must be refused before air). These go through
  the running gateway like any send you type yourself
- `interactive`: when the weak-DM case hits the hold, it waits up to 10
  minutes for you to send `/meshtastic_approve CODE` from your owner chat
- `stress`: the turn-budget case sends up to 11 DMs in 10 minutes (11 agent
  turns, about 25 s of gateway airtime)

Example:

```
npx tsx radio-tests/meshtastic/run.ts --config ~/openclaw-radio-tests/meshtastic.json --with cli
```

`--only dm-pki,chunking` runs a subset. `--list` prints all cases.

The report is printed at the end and saved as a .txt and a .json file under
`~/openclaw-radio-tests/results/`. The exit code is 0 when nothing failed.

The library prints "Packet N of type packet timed out" about a minute after
each test DM. That is expected: test DMs do not ask for an ACK.

## Unattended runs (macOS)

After the one-time setup, the tests can run on their own. In the clone:

```
sh radio-tests/install-auto.sh
```

This adds one LaunchAgent, `ai.openclaw.radio-tests.meshtastic`. It looks every
30 minutes whether something is due and usually finds nothing:

- the full run, once after each plugin update, at least 30 minutes after it
- the replay-24h case alone, once, a day later

Nobody has to start, confirm or read anything along the way. A run that is
stopped, or gets no answer to its first DM, is tried again, three times in all
and at most once per hour. A FAIL is reported and not repeated. The two suites
never run at the same time. All limits above stay in force.

To get the result as a one-line message, add this to the config, with your own
channel and chat:

```
"auto": { "with": ["cli"], "notify": { "channel": "telegram", "target": "CHAT_ID" } }
```

- `with`: opt-in groups for the full run. `cli` also checks sending. `[]` turns
  it off
- `notify`: leave it out to only write the report

```
npx tsx radio-tests/meshtastic/auto.ts --config ~/openclaw-radio-tests/meshtastic.json --check
```

shows what is due and does nothing. To pause both suites, create the file
`~/openclaw-radio-tests/state/auto.off`; to resume, remove it. To uninstall:

```
sh radio-tests/install-auto.sh --remove
```

The harness does not update itself. After a `git pull` in the clone, run
`npm ci` there.

## Reading the results

- PASS: the behaviour was seen on air and in gateway.log
- FAIL: the plugin did something it must not, for example it answered a
  replayed DM or sent a reply without PKI
- INCONCLUSIVE: the radio path hid the answer (a frame was lost, the gateway
  radio dropped a duplicate before the plugin saw it, or the agent worded its
  reply differently). Repeat the case. With a WARNING at the top
  of the report, look at the site first
- SKIP: a precondition was missing (an opt-in, or nothing old enough to
  replay yet)

## Cases and what they cover

| Case | Checks | Release item |
| --- | --- | --- |
| preflight | peer is not the gateway, EU868, not ham mode, knows the gateway's key, channel not busy | safety |
| radio-health | the gateway radio's noise floor and damaged packets. INCONCLUSIVE on a noisy site, with a WARNING at the top of the report | site |
| heard-stamps | after a gateway restart, saved stations must not look freshly heard | restart |
| dm-pki | DM in, agent reply out, reply PKI-encrypted | DM and PKI DM (#94, #104) |
| dashboard-feed | the dashboard feed answers, names the right node, shows the test node as just heard, and holds no positions, keys or texts | dashboard |
| tapback-in | a 👍 on the agent's reply gives a reaction line and no turn | tapbacks (#96) |
| chunking | long reply: every part at most 200 B, valid UTF-8, PKI, numbering if on | chunking |
| weak-dm | channel-key DM: dropped at the identity gate when the gateway pins the peer's key, held when it does not, never answered | weak-DM hold (#111), PKI-only (#104) |
| cli-dm-known-key | operator DM arrives PKI-encrypted | #104 |
| cli-dm-unknown-key | operator DM to a node without a key is refused, nothing on air | #104 |
| replay-fresh | same packet id 12 min later is dropped, no turn | replay drops (#103) |
| replay-24h | packet from a run 24.5 h or more earlier is dropped, no turn | replay drops (#103) |
| airtime-ledger | the gateway's airtime ledger charges at least the airtime heard on air | airtime limits (#98, #99) |
| turn-budget | the gateway stops answering after the per-sender cap | turn budget (#80) |

## What this suite cannot show on air

- On gateway firmware 2.7.15 and later the radio drops channel-key DMs to
  itself before the plugin sees them, so neither the identity gate nor the
  weak-DM hold can be reached over the air. They still matter for the HTTP
  transport, older firmware and licensed-mode nodes.
- The weak-DM hold and approve/deny path needs a sender whose key the gateway
  has not pinned. Every current node announces its key, so with your nodes
  the expected result is the identity-gate drop. The hold path is covered by
  the unit tests in `src/weak-dm-hold.test.ts`.
- A PKI key mismatch needs a node whose key changed after the gateway pinned
  it (factory reset or key regeneration on the peer). Not automated, because
  it changes the peer and needs a re-pin afterwards.
- Firmware-version differences (2.7 against 2.8) only show if you run the
  suite once per firmware.

## Clean up

The harness keeps nothing on the gateway side. To remove it:

```
trash ~/openclaw-radio-tests
```
