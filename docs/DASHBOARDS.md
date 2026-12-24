# Dashboards, reports and station maps

Your agent can show you what the Meshtastic gateway sees in three ways. All three
only read local state: nothing is sent on air and no setting changes.

| What | Where it shows | Ask for example | Holds |
| --- | --- | --- | --- |
| Live dashboard | Control UI and the OpenClaw apps (pinned widget) | "Show me a dashboard of the stations" | Current state plus group-log history. No positions, keys or message text |
| Station report | Any chat or email, as an image (PNG) or PDF | "Send me a station report on Telegram" | Same as the dashboard, as one static file |
| Station map | Any chat, as an image (PNG) or PDF | "Draw me a map of the stations" | Names, distances, bearings and positions. Owner only |

The bundled operate skill (`meshtastic-operate`) knows all three. It loads when you, the
owner, ask about the channel, or with `/meshtastic-operate` (`/meshtastic_operate` on Telegram).
It refuses requests that come in over the mesh.

![Station report, light theme](images/report-sample.png)

## Live dashboard

The skill pins `bundled-skills/meshtastic-operate/dashboard-widget.html` with
`show_widget` and grants it one read-only gateway method,
`meshtastic.dashboard.snapshot` (scope `operator.read`). The widget refreshes every
60 seconds without a model turn. You approve the feed once. A pinned
dashboard keeps the widget code it was pinned with, so after a plugin update ask
the agent to pin it again to get the new version.

```sh
openclaw gateway call meshtastic.dashboard.snapshot --params '{"hours":24}'
```

The answer is JSON: per account the own node, stations heard in 1 h and 24 h,
the bot's airtime budget, group messages per hour (from the group log, up to
168 h), the most active senders, the 50 most recently heard stations, the link to
the radio (`link`), the hourly station history (`history`), radio warnings
(`warnings`), plus `credit` for the footer line. Parameters: `hours` (1 to 168, default 72) and
`accountId`.

## Station report

```sh
openclaw gateway call meshtastic.dashboard.report --params '{"hours":72}'
```

This writes `<state dir>/reports/meshtastic-report.html` (mode 0600, replaced each
time) and answers with its `path`. The file is self-contained: inline CSS and
SVG, no scripts, no external resources, a Content-Security-Policy of
`default-src 'none'`, about 15 to 40 KB. OpenClaw does not send `.html` files as
chat attachments, so the agent opens the file with the browser tool and sends a
full-page screenshot (PNG), or a PDF if you prefer a document. Named accounts get
`meshtastic-report.<accountId>.html`.

## Station map

```sh
python3 <plugin dir>/bundled-skills/meshtastic-operate/station-map.py
```

Options: `--account <id>`, `--range <km>` (map radius; default fits most
recent stations), `--stale-days <n>` (default 7), `--rows <n>` (table rows,
default 40), `--title <text>`, `--out <file>`, `--no-footer`,
`--center LAT,LON` (centre for this map only), `--set-center LAT,LON` (save a
centre), `--clear-center` (delete it).

The centre is your gateway's own position from the node book (its GPS fix or
fixed position). If the gateway reports no position, the map uses a centre you
saved with `--set-center`. Without either it falls back to the middle of all
stations, says so on the map, and prints a hint; the skill then asks you once
for a centre. A saved centre stays in `<state dir>/meshtastic-map-centre.json`
(mode 0600, named accounts `meshtastic-map-centre.<accountId>.json`) and is
never sent on air. Decimal degrees, for example `51.5007,-0.1246`.

It reads the node book (`meshtastic-nodes.json`, named accounts `meshtastic-nodes.<accountId>.json`) and writes `<state dir>/reports/meshtastic-map.html` (mode
0600). The map is relative: your gateway in the centre, north up, distance
rings and bearings, colour by last heard, a triangle for reduced position precision, a ring for direct (0 hop) stations, far stations as arrows on
the edge ring, and a table sorted by distance. No map tiles, no scripts, no
network, no extra Python modules. It prints a one-line summary for the chat.

![Station map, dark theme](images/map-sample.png)

The map shows other people's positions and your own. The skill makes it only
on your explicit request, sends it only to you, and never answers a mesh DM
with it. For an interactive web map, ask for a geojson.io link instead
(docs/meshtastic.md, "Recipe: node map on demand"); read its privacy note first.

## Packets by kind

`packetKinds` in each account of the feed tells what fills the channel: how many packets of each kind the gateway's node received by radio in the last 24 hours. `sinceS` says how many seconds the counts cover. They are in memory only, so they start again with the gateway. There is no sender, no channel and no content in them.

```json
{ "sinceS": 86400, "counts": { "telemetry": 1312, "position": 704, "name": 398, "hidden": 151, "text": 87 } }
```

The kinds are `text`, `position`, `telemetry`, `name` (node info), `confirmation` (routing), `path` (traceroute), `other`, and `hidden` for packets of a channel whose key the node does not have. The node hands on each packet once, and only those for everybody or for itself. Its own packets and those from MQTT do not count.

## Station history

The dashboard and the station list show the current state. To answer "since when do we hear less?", the plugin can keep a small history. It is off by default.

```bash
openclaw config set channels.meshtastic.stationHistoryDays 90 --strict-json
```

Once per hour, while the radio is connected, one line goes to `~/.openclaw/state/meshtastic-station-history.jsonl` (mode 0600, named accounts `meshtastic-station-history.<accountId>.jsonl`):

- `gauges`: `known`, `heard1h`, `heard24h`, `direct24h` (no hop in between), `mqtt24h`, `snrMedian24h`, `channelPercent`, `txPercent`, `noiseFloorDbm`, `batteryPercent`
- `counters`: `rx` (received, good and damaged), `rxBad` (damaged), `tx` (sent), counted since the radio started
- `uptimeS`: seconds since the radio started

A reading the radio did not report is left out.

After a gateway restart, the plugin fills its node list from the radio again, and the radio keeps only a limited number of nodes (about 250 on some boards). On a busy mesh `known` and `heard24h` can therefore drop after a restart although the mesh is the same. `heard1h` is hardly affected, so use it to compare days.

It holds numbers only: no names, ids, keys, positions or message text. Nothing is sent on air. Lines older than `stationHistoryDays` are removed. Setting it back to 0 stops the recording and keeps the file; delete the file to remove the history.

The feed `meshtastic.dashboard.snapshot` returns a summary per UTC day in `stationHistory.days`, oldest first: the lowest, middle and highest value of each gauge, and how much each counter grew that day. A restart of the radio is taken into account. `historyDays` sets how many days you get (default 30, at most 90):

```bash
openclaw gateway call meshtastic.dashboard.snapshot --params '{"historyDays": 60}'
```

- Share of damaged packets on a day: `counters.rxBad / counters.rx`.
- `samples` below 24 means the gateway or the radio was not connected all day. Do not compare such a day with a full one.

## Radio warnings

With `radioAlerts` on, the dashboard and the report also show open and past warnings about the radio: more noise, fewer packets, a quiet node or a low battery. Off by default, set per node, no airtime. See [RADIO-WARNINGS.md](RADIO-WARNINGS.md), which also describes the feed for a status panel of your own.

## Status panel on the wall

A Raspberry Pi with a touch display can show the same numbers all day, without access to the gateway. See [STATUS-PANEL.md](STATUS-PANEL.md).

## Look and footer

Report, widget and map share one look: monospace readouts, thin rules, square
bars, one accent colour, light and dark themes, readable on a phone. The skill
asks the agent to use the same look for other graphics it draws for you.

Each ends with one small line, "Generated with openclaw-meshtastic v&lt;version&gt; for
OpenClaw by fintlp", linking this repository. It holds no data about your mesh.
To leave it out:

```sh
openclaw config set channels.meshtastic.reportFooter false --strict-json
```

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| "unknown method meshtastic.dashboard.snapshot" | Plugin older than 2026.12.9, or not loaded | Update the plugin; check `openclaw plugins list` |
| The widget shows "Could not read the feed" | The feed grant was declined | Ask the agent to pin the dashboard again and approve the feed |
| The report history chart says the group log is off | Channel monitoring is off (`groupPolicy` "disabled") | Current state still shows; history needs the group log (docs/GROUP-LOG.md) |
| You get a text overview instead of an image | The browser tool is off or does not open local files | Turn on the browser tool, or open the file on the gateway machine (the agent tells you the path) |
| There is no `station-map.py`, or reports have the old look | Plugin older than 2026.12.10 | Update the plugin |
| Distances look too long, and the map says "centred on the median station" | The gateway reports no position (no GPS fix, no fixed position) | Give the agent a centre, or run with `--set-center LAT,LON` once |
| The map has no stations | No station has shared a position yet, or the wrong `--account` | Check the summary line; positions come from nodes that send position packets |
