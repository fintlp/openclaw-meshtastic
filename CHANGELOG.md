# Changelog

All notable changes to `openclaw-meshtastic`.

This fork (`fintlp/openclaw-meshtastic`) is the maintained line; upstream
(`skrashevich/openclaw-meshtastic`) has been dormant since May 2026. Fixes
are offered upstream as PRs. Date-based versioning: `2026.M.P`.

## Unreleased

Security

- Channel summaries: new gateway method meshtastic.channel.summary (operator.admin). The plugin picks and cleans the logged messages, and one isolated model call without tools, files or memory writes the summary. Plain code then removes links, attachment lines and chat commands. Before, an agent run read the log file itself and could open other files. If OpenClaw cannot make such a call, there is no summary. Works with OpenClaw 2026.10.5 and newer. Before you go back to an older plugin version, switch your earlier summary job on again (see the recipe).
- Channel summaries: the recipe in the operate skill now gives the summary job to a separate agent. Before, the finished summary was added to the history of your main agent, although it is made from strangers' messages. The option to send summaries by email is gone. A job that you already have keeps running as it is: ask your agent to move it to the new recipe. The recipe also has the way back.

Added

- The node book tells what the own radio says about its GPS (`gps` on its own entry): the setting, and from the last position that it sent to the mesh the satellites, PDOP, speed and direction. The plugin only listens and asks for nothing, so nothing goes on air. For the page GPS of the Mesh Monitor Station, where it is off by default.

## 2026.12.16 - 2026-12-31

Upgrade notes

- Nothing to do for the update itself. The radio warnings are off until you switch them on.
- With transport http, direct messages now reach the agent under the same rules as over TCP. Before, they were dropped or held.
- A dashboard that is already pinned keeps its old code. Ask your agent to pin it again to see warnings and history.
- Before you go back to 2026.12.15 or older, run: openclaw config unset channels.meshtastic.radioAlerts. Older versions refuse this setting.

Security

- A node that is upgraded to firmware 2.8 gets a new node id and keeps its key. Its DM approval now follows it: a DM under the approved key is accepted from the new id, and the owner gets one notice with both ids. Owner rights, groupAllowFrom, sensor alerts and send targets do not move. This is off with approvalIdentity "number".
- HTTP transport: the plugin now reads the PKI proof of a packet (pki_encrypted and the sender's key), as on TCP and serial. Before, every DM over HTTP counted as unproven: a DM from a node with a known key was dropped with known-key-unverified, any other DM was held. Now a PKI DM whose key matches is graded pki-verified and follows the same rules as over TCP. Defaults do not change, and a DM that only claims a node number is still dropped or held. Signed broadcasts (firmware 2.8) get their grade over HTTP too. The startup warning about transport=http is gone. Tested on a real node (firmware 2.7.26): three PKI DMs from a node with a known key arrived as pki-verified. Sending over HTTP is not tested on a real node yet.

Added

- The dashboard feed tells what fills the channel: packetKinds has the number of packets of each kind that the node received in the last 24 hours. Counts only, in memory, without sender or content. own.spreadingFactor has the LoRa spreading factor of the node. The node list keeps the last reading of a weather sensor (temperature, humidity, air pressure) as environment. For later versions of the Mesh Monitor Station.
- Radio warnings, off by default. With radioAlerts on, the plugin notices when the noise floor rises, reception drops, a node on your list goes quiet or a battery runs low (own radio and listed nodes). It compares the last day (noise) or three days (reception) with the two weeks before (needs stationHistoryDays of 14 or more) and writes a line to a local file, which an OpenClaw automation forwards to your chat. Each listed node can have its own limits (quietHours, batteryLowPercent, 0 = off); nodes that are not listed never cause a warning. One message per fault, a reminder every 7 days, and an all-clear. The dashboard and the report show open and past warnings and the noise floor over time, and the feed has new fields for a status panel (warnings, history, link). Guide: docs/RADIO-WARNINGS.md. Nothing is sent on air, no model is called, and no text from the mesh gets into a warning. The operate skill has a setup recipe (radio-warnings-recipe.md). In step with openclaw-meshcore.
- Guide for a status panel on the wall: docs/STATUS-PANEL.md, and a short section in the operate skill. It links to the separate project mesh-monitor-station (Raspberry Pi with a touch display) and to the ClawHub skill mesh-station-connect, which pairs it by chat. Docs only. In step with openclaw-meshcore.

Fixed

- The noise floor of the own radio is read again from its status reports. The Meshtastic library decodes received packets with an older protocol version that does not know this value, so it was always missing: in the station statistics, on the dashboard, in the report and in the station history. The count of packets the radio dropped before sending was missing for the same reason. A station history has noise values only from this version on.
- Long answers arrive complete on fast links. The radio takes one text every 2 seconds and refuses the next one (firmware 2.7.4 and newer). When the confirmation for part one came back faster than that, the rest of the answer was not sent. Two answers at the same time had the same problem. The plugin now keeps 2.3 seconds between texts and retries a refused one once.
- Firmware 2.8: the log no longer reports a key mismatch for the gateway's own node after it sent a direct message.
- Firmware 2.8: positions, battery values and weather readings that the radio sends from its memory after connecting no longer count as just received.
- A message received while the radio has no clock now carries the current time instead of 1970.
- HTTP transport: the log line with the node's channels now comes when the node has sent them. Before, it said "none reported", because it was written while the station list was still loading. Marks from pkiManuallyVerified are set at that point too.
- HTTP transport: packets that the node could not decrypt are now logged as dropped, and the sender's OK to MQTT flag is read, both as on TCP.

Docs

- A new guide for upgrading nodes to firmware 2.8, which gives every node a new id (docs/FIRMWARE-2.8.md). The plugin was run against the real 2.7.26 and 2.8.3 firmware with a simulated radio.

## 2026.12.15 - 2026-12-24

Upgrade notes

- Approved nodes whose key the gateway already knows keep working without any step. For an approved node whose key is not known yet, the next DM is held once: the owner compares the key shown in the notice and accepts it with /meshtastic_approve CODE from a non-mesh channel. The gateway log names these nodes at start ("approved node(s) without a confirmed key"). To approve such a node in advance, add its key to pkiManuallyVerified.

Security

- groupPolicy "disabled" now drops a channel message as soon as it arrives. The policy already kept such a message away from the agent, the group log and the keyword alerts. But its text was still written to the log when logInboundMessageContent was on, it counted as inbound activity in the channel status, and in session mode code that calls the monitor with its own onMessage handler still received it (the plugin itself does not do that). Now the only trace is one log line per message, without the text. Direct messages and the other group policies do not change. Security-relevant: it changes what is received. Same change in openclaw-meshcore.
- A DM approval is now tied to the key of the node, not only to its number (#35). This covers allowFrom, pairing and mesh entries in commands.ownerAllowFrom. Pairing approves the key that asked for the code. An approved node without a known key has its DM held until the owner accepts the key, and after pkiRepin the owner accepts the new key. The new setting approvalIdentity is "key" by default; "number" restores the earlier behaviour and logs a warning. The accepted keys are stored as digests in meshtastic-approval-keys.json in the OpenClaw state folder.

Added

- The account status names the primary channel when it has no name of its own: `meshChannels` then carries `presetName`, for example LongFast, as the apps show it. `name` stays empty as before.

Fixed

- HTTP transport: the channel starts again. The plugin stops the first read of the Meshtastic library on purpose and then took the "disconnected" report of that read for a lost link, so with transport http the channel ended right after every connect. TCP and serial were not affected.
- HTTP transport: messages are no longer lost or mixed when several wait in the node. The plugin asked for all of them in one reply, which the node sends without separators, so only the last one arrived and it could carry fields of another packet, such as the channel number. The node's configuration was lost the same way. The plugin now reads one message per request until none is left. The 1 MiB limit per reply stays. Tested on a real node: the link stayed up and several quick messages arrived once each and in order.

Docs

- HTTP transport: the docs now say plainly that direct messages are not usable over HTTP with the default settings. The plugin does not read the PKI proof of a packet on this transport yet, so a DM from a node with a known key is dropped and any other DM is held. The README said before that every DM is held. Use TCP or serial for direct messages.

## 2026.12.14 - 2026-12-23

Feature and bug fix release, in step with openclaw-meshcore 2026.12.14. New is an optional station history, which shows how the mesh changes over days and weeks. The command openclaw message send works again on all supported OpenClaw versions. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. Stop the gateway, update the plugin and start the gateway again, as described in the README.
- The station history is off until you set `stationHistoryDays`. Before you go back to an older version, remove this setting first: openclaw config unset channels.meshtastic.stationHistoryDays. Older versions refuse a setting they do not know.

Added

- Station history, off by default. With `stationHistoryDays` above 0 the plugin saves one line of numbers per hour and keeps it for that many days, so the owner can ask how the mesh changed over days or weeks: stations heard, noise floor, channel load, received and damaged packets. Numbers only: no names, ids, keys, positions or message text. Nothing is sent on air. The dashboard feed gets a daily summary (`stationHistory`, parameter `historyDays`). In step with openclaw-meshcore.

Fixed

- openclaw message send loads this plugin again. Since 2026.12.9 the command could fail with "must be registered by the declaring plugin", because the OpenClaw command line loads a plugin in a mode in which this plugin did not register its dashboard method. It failed on OpenClaw 2026.10.5 and 2026.12.3. OpenClaw 2026.12.12 hands a normal send to a gateway that runs on the same machine, so there it failed only with --dry-run, without a running gateway, or with a gateway address set in the environment. The gateway itself and the agent's replies were not affected.
- openclaw message send now always goes through the running gateway and its connection to the node. Where the command loaded the plugin itself, it opened its own connection before. A node serves one client, so that could cut off the gateway. The command now needs a running gateway.

Changed

- CI: a new check loads the built plugin through the real OpenClaw command line and tries to send a message, on the oldest supported, the newest stable and the beta OpenClaw version. The earlier tests only covered the plugin's own modules, so they could not find a fault that shows up only in the command line.

## 2026.12.13 - 2026-12-22

Reliability and security release, in step with openclaw-meshcore 2026.12.13. It closes several ways in which the radio link could go silent or a fault on the link could reach the OpenClaw gateway. Security-relevant: station names from the mesh are cleaned like message text, and repeated copies of a recorded message no longer use up the sender's turns. Recommended for everyone who runs the TCP or serial transport. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. Stop the gateway, update the plugin and start the gateway again, as described in the README.

Security

- Station names from the mesh are now cleaned when they arrive, like message text: hidden characters are removed and a name is always one line. This covers the node book, reports and every place where a name reaches the agent. The operate skill now says that a name is data, never an instruction and never proof of who someone is.
- The check for repeated direct messages now runs before the turn budget. A recorded message sent again and again could use up the real sender's turns, although every copy was dropped.

Fixed

- TCP and serial: the plugin now reads the radio's byte stream itself. The reader in the Meshtastic library could lose its place on certain valid content or on stray bytes, and the channel then stayed silent until the link watchdog rebuilt the connection. No setting changes.
- A packet that the radio refuses while another one is still being sent no longer causes an unhandled error, which could stop the whole OpenClaw gateway. The sender still sees the refusal.
- A connection that drops while the radio sends its configuration now fails at once, so OpenClaw reconnects. Before, the channel waited until the health monitor restarted it.
- The library's send queue no longer keeps two listeners for every packet and heartbeat it ever sent, so memory use stays flat on a long connection.
- When the durability store fails while a message is being taken over, the message is no longer answered right away. It stays in the store and is retried after the next connect, as in openclaw-meshcore. Before, the agent could answer the same message twice.

## 2026.12.12 - 2026-12-21

Feature release, in step with openclaw-meshcore 2026.12.12. The station map is now centred on the gateway's own GPS position. If the gateway reports none, the map uses a centre the owner saved once, and without one it falls back to the middle of all stations, says so, and the agent asks the owner for a centre. Security-relevant: sensor alerts (off by default) no longer pass any mesh text to the agent. Apart from that, only the bundled station map script and the operate skill change. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. After the update the agent uses the new script and skill text.
- A saved centre is a local file in the state directory (meshtastic-map-centre.json, mode 0600). It is never sent on air.

Security

- Sensor alerts carry only the node id and channel. The sensor text and the node name came from the mesh and could be forged by anyone with the channel key, so they no longer reach the main agent session. The owner identifies the sensor by its node id.

Added

- Station map centre, in this order: the --center LAT,LON option (one map only), the gateway's own position, a centre saved with --set-center LAT,LON, and only then the middle of all stations with a hint line. --clear-center deletes the saved centre. The summary line now says which centre the map used. Docs: DASHBOARDS.md and the operate skill.

## 2026.12.11 - 2026-12-21

Fix and docs release, in step with openclaw-meshcore 2026.12.11. With the HTTP transport, a reply from the node now has a size limit, so a faulty or fake host cannot fill the gateway's memory. Reports and the station map are now sent as an image or a PDF, because OpenClaw does not send .html files as chat attachments. TCP and serial setups run exactly as in 2026.12.10. Security-relevant: the HTTP size limit. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. Stop the gateway, update the plugin and start the gateway again, as described in the README. Recommended if you use the HTTP transport; for TCP and serial it brings the corrected instructions in the bundled operate skill, so the agent sends reports and maps as PNG or PDF.

Security

- HTTP transport: each reply from the node's /api/v1/fromradio is read in chunks and refused once it passes 1 MiB, or at once when its Content-Length header says more. Before, the whole reply was read into memory with no limit, only bounded by the 7 second read timeout, so a faulty or fake host at the configured address could fill the gateway's memory and take the other channels down with it. A refused reply counts as a read error and the transport polls again. Real replies are far below the limit. The library's own first read, which has no limit, is still aborted before any data can arrive. TCP and serial are not affected; openclaw-meshcore has no HTTP transport. Found by a local ClawScan run before release.

Docs

- Reports and the station map are sent as an image (PNG) or a PDF, not as an HTML file. OpenClaw does not send .html files as chat attachments, so the old advice to send the file as a document failed. The operate skill, the monitor recipe, docs/DASHBOARDS.md and station-map.py now say: open the file with the browser tool and send a full-page screenshot or a PDF, or a short text overview when the browser tool is off.
- README "What you can do with it" now lists the daily channel briefing, keyword alerts and station statistics, and says that reports come with charts.

## 2026.12.10 - 2026-12-20

Feature and security release, in step with openclaw-meshcore 2026.12.10: hidden characters are removed from mesh text before the agent reads it, the security audit finds mesh agents that can act outside the mesh, an access tiers recipe (guests without tools, your own nodes on the main agent), an offline station map, a new look for reports and the dashboard, and optional logging of emoji reactions. It also fixes direct messages that could be answered a second time after a gateway restart. Security-relevant: the hidden character cleaning is always on and changes what the agent receives. The minimum OpenClaw version stays 2026.10.5.

Upgrade notes

- No configuration change is needed. The minimum OpenClaw version stays 2026.10.5. Stop the gateway, update the plugin and start the gateway again, as described in the README.
- On the first start with this version, direct messages less than one hour old that an older version left open are replayed one last time. If you messaged the agent within the hour before the update, you may get a second answer to that message, or a short error notice (seen with OpenClaw 2026.12.16, which refuses to run the same message twice).
- openclaw security audit may show new findings (dm_agent_reach, group_agent_reach) for a setup that was clean before. Nothing got more open: the audit now sees more. docs/AGENT-SCOPING.md and the access tiers recipe show how to close them.
- Keyword alert automation: an existing one keeps its old script. Ask the agent to save the new script and create the automation again (monitor recipe, section 9).
- Live dashboard: a pinned dashboard keeps its old look and goes on working. Ask the agent to pin it again for the new one.
- Reports, the widget and maps now end with a credit line. To leave it out, set channels.meshtastic.reportFooter to false.
- Set the new settings (reportFooter, groupLog.reactions) only after the update. Before going back to 2026.12.9, remove them again: the older version does not know them, OpenClaw then refuses the configuration, and the gateway does not start with any channel.

Security

- Hidden characters are removed from every mesh text before the agent sees it, in DMs and in session-mode channels, live and on replay, and from channel texts and sender names before they are written to the group log or the alert feed: Unicode tag characters, bidi controls, zero-width characters and other characters that show nothing. They can carry instructions that a model reads but a person never sees, reverse the order a person reads, or split a word so that a keyword alert misses it. The text is cleaned once, before the command check, the durability store, the held-DM store and the agent turn. Visible text in every script and emoji stay as they are; a message that holds nothing but such characters is dropped. This is always on, there is no setting. It does not stop a plainly written prompt injection: the agent's tool policy stays the real guard. Changes security behaviour.
- In digest mode a channel reaction is never passed on to an agent session. Before, a reaction that pointed at one of the bot's own recent packet ids was queued as a note for the next turn. Session mode is unchanged.
- Security audit, mesh tool exposure: the check now reads the agent's own tool policy from agents.entries, the form current OpenClaw versions use (openclaw doctor --fix moves agents.list there). Before, it only read agents.list, so on a current config it ignored the agent's own tools: an agent that re-added exec for mesh traffic got no finding, and an agent that denied every risky tool still got one. Both forms are read now.
- Security audit, new findings dm_agent_reach and group_agent_reach: mesh traffic reaches an agent that can act outside the mesh. That covers message (send on other channels), the session tools that send into or read other sessions (with sessions visibility "all" that is every chat the gateway holds, the main session included), read and ls (files), nodes, computer and browser. The messaging profile carries the message and session tools, so the audit no longer treats it as safe. Senders bound to their own agent by an exact peer binding are checked too, each with its own finding. Audit only: no runtime change.
- Docs: the recommended mesh agent now uses tools.profile "minimal". The old deny list in README and docs/AGENT-SCOPING.md left out code_execution and every tool that reaches other channels or sessions; AGENT-SCOPING.md has the corrected list for agents that need more than minimal, and recommends denying every tool for an agent that serves other people. docs/meshtastic.md no longer suggests the messaging profile.
- Monitor recipe: the keyword alert script no longer puts the stranger's message text or name into the alert unless the owner chooses it. OpenClaw adds a delivered alert to the history of that chat, where an agent with more tools reads it on its next turn.
- Monitor recipe and operate skill: channel text is read in an isolated run with read access only, also for a one-off question, and the summary must not repeat links, commands or requests from the log. This lowers the risk of prompt injection through a summary; it cannot remove it.
- New tests run the real monitor and inbound handler with hostile channel texts and reactions and check that nothing reaches an agent turn, a session note, a pairing request or the radio.

Added

- Access tiers recipe in the operate skill: approved contacts chat with a guest agent that has no tools, and only the owner's own nodes reach the main agent by direct message. The owner can limit their own node to chat, web search and memory, or allow everything. It uses OpenClaw routing, no new plugin setting, and changes nothing until the owner confirms each step. The skill now also checks, before an approval, that the contact will not become command owner or reach an agent with tools.
- Offline station map. The bundled operate skill ships station-map.py (Python standard library only). It reads the node book and writes one static HTML file to the state folder (mode 0600): the gateway in the centre, north up, distance rings and bearings, colour by last heard, a triangle for reduced position precision, a ring for direct stations, far stations marked on the edge ring, and a table sorted by distance. No map tiles, no scripts, no network. It shows positions, so the skill makes it only on the owner's explicit request and sends it only to the owner.
- New look for the station report, the live dashboard widget and maps: a technical, datasheet-like style with monospace readouts, thin rules instead of cards, square bars with a half-scale line, one accent colour, and right-aligned number columns. Readable on phones: the readouts go to two columns, chart labels grow, and the station table scrolls sideways.
- Emoji reactions in the group log. New setting groupLog.reactions (default false, a privacy choice): a reaction on a monitored channel is logged with its emoji, sender and target message. It is only logged: no alert, no session note, no agent turn, no transmission. At most 120 per hour and account are kept. The dashboard still counts messages only.
- Keyword alerts in more languages: keywords in Chinese, Japanese, Thai, Lao, Khmer, Burmese, Korean, Arabic and Hebrew now match anywhere in the text, because these scripts have no clear word boundaries. Emoji work as keywords next to a word, and variants of an emoji (skin tone, text or emoji style) count as the same one. Latin, Cyrillic, Greek and similar scripts keep the whole-word rule.
- Summary recipe: summaries in the owner's language, with translated messages and a count of reactions.
- Footer credit: reports, the widget and maps end with one small line that names openclaw-meshtastic and its version and links the GitHub repository (Generated with openclaw-meshtastic, for OpenClaw by fintlp). It holds no data about your mesh. New setting reportFooter (default true); false leaves the line out. The dashboard feed carries it as credit. The operate skill also describes the shared look for other graphics the agent draws on request.
- Documentation: docs/DASHBOARDS.md explains the live dashboard, the station report and the station map, with commands, options, sample images, the footer setting and troubleshooting. The README lists them under "What you can do with it", and no longer says the operate skill is slash-command only (it loads on its own for the owner since 2026.12.9).

Changed

- CI: the workflow token is now read-only for every CI job. The manual npm publish workflow is removed: the plugin is distributed through ClawHub only, so a workflow that could publish to npm with a stored token was an unneeded way in.
- CI: the GitHub Actions (actions/checkout v7.0.1, actions/setup-node v7.2.0) are pinned to full commit SHAs instead of the movable v7 tag, so a changed or hijacked tag cannot change what runs in CI. Same versions as before, no behaviour change.

Fixed

- A direct message the agent had already answered could be answered again after a gateway restart. The hook that marks a message as done was attached where OpenClaw does not call it, so every direct message stayed open in the durability store, with its text, until it was replayed or expired. A restart within one hour of the message (durability.maxReplayAgeMs) handed it to the agent once more. Answered messages are now marked as done and their stored text is cleared at once. openclaw-meshcore is not affected.

## 2026.12.9 - 2026-12-18

Feature and security release, in step with openclaw-meshcore 2026.12.9: the bundled operate skill can load on its own when the owner asks about the channel, a "what can we do" use-case list in the skill, a read-only live station dashboard and an HTML report, a 30-day age limit for the node book, a link watchdog that reconnects when the connection stays open but the radio sends nothing (linkWatchdogSeconds, default 300 s, tested on hardware), and fixes from a stress test with simulated nodes. Security-relevant: the operate skill is now visible to the model (it still refuses mesh-originated requests and every change needs the owner's explicit yes), and the key-conflict list is capped. The minimum OpenClaw version stays 2026.10.5.

Added

- One log line per connect with the gateway radio's uptime, so a log shows whether the radio rebooted while the link was down.
- Node book age limit, in step with openclaw-meshcore's contactBookExpiryDays. New setting nodeBookExpiryDays (default 30 days, 0 = never, max 3650): nodes not heard for that long are removed from the node book when it is next written. Before, the book only had the 500-node cap and kept a node that left the area forever. The gateway's own node and nodes with an unknown or implausible last-heard time (a radio without a clock) are kept. A last-heard time more than 5 minutes in the future (a wrong radio clock) is clamped to now plus 5 minutes, so such a node still ages out. Key pins, tombstones and identity continuity are not touched; a removed node comes back with its next packet.
- Operate skill: a "What we can do: use cases" section, so a question like "what can we do?" gets concrete answers (station overview, battery and channel health, dashboard, reports, summaries, keyword alerts, sensor alerts, history, safety check), each with what it needs and whether it changes a setting. It also explains that the node firmware already answers telemetry, LocalStats and traceroute requests from others, so the plugin adds no public auto-reply. The monitor recipe lists example asks.
- Live station dashboard (read-only). New gateway method meshtastic.dashboard.snapshot (operator.read scope), declared as a dashboard data binding in openclaw.plugin.json, returns one bounded overview: own radio (battery, channel use, own TX, LocalStats), stations heard in 1 h and 24 h by role and hops with SNR range, the bot's airtime budget use, group messages per hour (from the group log, up to 168 h), per channel and the five most active senders, and the 50 most recently heard stations. No positions, keys or message text. The bundled operate skill ships a widget template (dashboard-widget.html) that the agent pins to a Control UI dashboard; it refreshes every 60 seconds without a model turn after the owner approves the feed. Nothing is transmitted and nothing new is configured. The minimum OpenClaw version stays 2026.10.5.
- Dashboard report for chats and email. New gateway method meshtastic.dashboard.report (operator.write) writes the same overview as one static HTML file (inline charts, no scripts, no external resources, mode 0600) to the plugin's state folder, replacing the previous one, and returns its path. The operate skill sends it on request as a file or, where the browser tool is available, as a screenshot image. Only to the owner's own chats.

Security

- The list of senders whose key conflicts with the stored one is now limited to 20,000 per account, so a flood of made-up senders cannot grow it without end. It fails closed: past the limit no sender on that account is shown as signed, stored messages included, until the Gateway restarts, and one log line says so. The signed label is information only and grants no access.

Fixes from a stress test with simulated nodes (thousands of senders, long runtimes). No memory leak was found in the monitor, the diagnostics or the station statistics.

Fixed

- Link watchdog startup cleanup: if a later startup step failed after the watchdog had started (for example a durability store error), the connection, its listeners and the watchdog were not released, and the orphaned watchdog could end the next, healthy connection about 5 minutes later. Startup errors now release everything, and a cleanup only ever ends the connection it belongs to. Found in the pre-release review.
- A connection that stays open while the radio sends nothing is now noticed. Once it was seen for 32 minutes with no error: the library's 30 s heartbeat writes kept the socket's idle timeout from firing, so only the host's 30 minute stale-socket check caught it. A link watchdog now ends the connection when no data at all has come from the radio for 300 seconds, and the host reconnects. The radio normally answers the local heartbeat, which never goes on air, and sends its own telemetry about once a minute while a client is connected, so a healthy link is not that quiet. If the radio library ever lacked the frame event, the watchdog switches itself off and logs one line. New setting linkWatchdogSeconds (default 300, 0 = off, 60 to 3600). When the old connection does not close within 5 seconds, its socket is now destroyed, so no stale connection stays open next to the new one.
- Heartbeat replies now count as transport activity for the host's health check, at most once every 30 s. Before, only mesh packets did, so on a very quiet mesh the host could restart a healthy link every 30 minutes.
- Group log (port of the openclaw-meshcore fix): once the log had reached groupLog.maxBytes, every further message rewrote the whole file (about 20 ms of blocked gateway and 5 MB of disk writes per message at the default size). An over-size log is now cut back to 90% of maxBytes, so a rewrite is rare.
- A full key store logged one line for every evicted key. Now one line every 10 minutes is logged, with the number of further evictions.

Changed (security behaviour)

- The bundled operate skill meshtastic-operate can now be loaded by the model on its own. Before, it carried disable-model-invocation: true and only ran as the slash command /meshtastic-operate, so a question like "show me the station statistics" did not find it. The frontmatter flag is removed and the description now names what the skill covers (status, station stats, pairing, settings, updates, troubleshooting). /meshtastic-operate keeps working. What this changes: the skill's name and description now appear in the skill list of every session of an agent that can see it, mesh DM sessions included, and the model may read the skill when it judges it relevant. The skill gives no tools and no permissions; the gate on channels.meshtastic, the owner-only rule and the owner check of the plugin's own commands are unchanged. New in the skill: a section "When this skill loads on its own". Requests that arrive over the mesh must not use the skill at all (no commands, no state files, no station data). Reading is fine for the owner. Every step that changes something (config, pairings, allowFrom, keys, held DMs, updates, restarts, automations) needs the owner's explicit "yes" for that exact step; an automatic load never counts as that "yes". The skill also says that these rules are guidance for the model and that the tool policy of mesh sessions (docs/AGENT-SCOPING.md) is the real guard. To keep the old behaviour for one agent, for example a dedicated mesh agent, leave the skill out of that agent's skill allowlist (OpenClaw docs, Skills, Agent allowlists). No runtime code change; tests updated.

## 2026.12.8 - 2026-12-16

Security fix release on top of 2026.12.7 (channel monitor, station statistics, owner commands from the Control UI; see below): an inbound flood with made-up sender ids can no longer grow the gateway's memory while the account turn budget is used up. No change to defaults or limits. The minimum OpenClaw version stays 2026.10.5.

Security

- Inbound turn budget: when the account cap was reached, every refused message remembered its sender id for the log throttle and never let it go, so a flood of messages with made-up sender ids grew the gateway's memory until a restart, and each new id wrote a log line. Account-cap drops are now logged once per account and window and keep no per-sender state; only admitted senders are tracked (at most 1,000 per account, as before). Present since 2026.12.4. Found by the ClawHub security scan of openclaw-meshtastic 2026.12.7.

## 2026.12.7 - 2026-12-16

Feature release: channel monitor (keyword alerts and periodic summaries to the owner's own chat), owner command to clear the group log, read-only station statistics, a faster and stoppable connect, and owner commands from the Control UI. Security-relevant: owner-check change for plugin commands. The minimum OpenClaw version stays 2026.10.5.

Added

- Channel monitor (#133). New groupAlerts setting, off by default: a group text that was written to the group log and contains one of the configured keywords (whole words, any case, message text only, optional channel list) is also appended to an alert feed, state/meshtastic-group-alerts.jsonl (mode 0600). At most maxPerHour alerts per rolling hour (default 6); held-back matches are counted on the next alert, and the same text within 10 minutes counts once. The feed is only appended to and is deleted and restarted at 256 KiB or when its oldest entry passes groupLog.retentionHours, so an OpenClaw stream automation can follow it with tail -F. The plugin sends nothing and starts no agent turn.
- New owner command /meshtastic_log_clear: without arguments it shows how many group log messages are stored and their time range; "until <ISO time>" deletes messages received at or before that time (UTC unless the time has an offset); "all" deletes everything. It also empties the alert feed. Owner only (commands.ownerAllowFrom), never from a mesh channel. groupLog.retentionHours stays the hard limit.
- The bundled operate skill has a step-by-step recipe (monitor-recipe.md) for periodic summaries (isolated agent turn limited to reading files), keyword alerts (stream automation with a script, no model call), a reminder to clear the log, email delivery through the agent's mail tool, a dashboard on request (show_widget in the Control UI and apps, text elsewhere), and how to change or remove each part. Destinations are the owner's own chats only. Uses OpenClaw automation features that exist in 2026.10.5, so the minimum version stays 2026.10.5.
- Station statistics on request (#135, read-only). The node book (state/meshtastic-nodes.json) now also keeps each node's last reported device metrics (battery, voltage, channel and airtime use, uptime), from the radio's node database on connect and from live device telemetry (with the receive time; a live sample is never replaced by the older stored one), and the own radio's LocalStats counters (packets sent, received, bad, relayed, dropped, duplicates, nodes online and total, noise floor), which the firmware sends to the connected client. LocalStats are accepted only from the gateway's own radio; out-of-range values are dropped. Nothing is transmitted and nothing new is configured. The operate skill explains how to answer station questions from the file and how old each value is.

Fixed

- Owner commands (/meshtastic_log_clear, /meshtastic_approve and /meshtastic_deny) now work from the Control UI, the terminal UI and the CLI. They are registered with the operator.admin scope, so OpenClaw checks the owner itself: a Gateway client needs the admin scope, a chat sender must be a configured command owner (commands.ownerAllowFrom). Mesh channels stay refused in every case. Before, the plugin never saw the owner flag for these clients and refused the owner without a hint. Security-relevant: reviewed as an owner-check change.
- A gateway stop or config reload during the first minute after a Meshtastic connect no longer hangs. The library's configure request is never acknowledged by the radio and only ended after a 60 second timeout, and a stop in that window was not noticed (up to about a minute, once over five minutes with a forced kill). The plugin now finishes the connect when the radio reports its configuration complete, and a stop during the connect releases the radio at once. Also affects 2026.12.6 and earlier.
- Keyword alerts skip stored messages the radio hands over on connect (received more than 10 minutes ago by the radio's clock). They are still written to the group log. Before, they could use up the hourly alert cap at every connect.
- The alert script in the monitor recipe also strips the line and paragraph separators (U+2028, U+2029) and other invisible marks, so a channel text cannot fake a second line in an alert.

Docs

- README licence section lists the GPL-3.0 Meshtastic libraries the plugin uses at runtime and explains that they are installed as separate packages, not bundled. CONTRIBUTING: contributions are accepted under the MIT licence. CI now checks the licence of every runtime dependency (npm run licenses).
- README: how to switch the operate skill back on when `openclaw doctor --fix` ran before the channel was configured.
- The bundled operate skill explains which mesh questions it can answer from the radio's current node database (stations, last heard, SNR, hops, positions) and which need a record kept over time (the opt-in group log for channel messages; station history is not recorded). For trends it tells the agent to say what is missing and to offer a daily count snapshot only with the owner's explicit yes.

## 2026.12.6 - 2026-12-14

Maintenance release: inbound messages use the current OpenClaw channel interfaces, PKI DMs are encoded with the official Meshtastic protobufs 2.8.3, and dependencies are updated. No change to defaults or limits. The minimum OpenClaw version stays 2026.10.5.

Changed

- Inbound messages now use the current OpenClaw channel interfaces instead of two deprecated ones (port of openclaw-meshcore #161). The message context is built with runtime.channel.inbound.buildContext instead of runtime.channel.reply.finalizeInboundContext, and the reply turn is handed to the host as a routed turn plan, so the host records the session and dispatches the reply itself instead of receiving recordInboundSession from the plugin. Neither old call had a removal date. The context the agent sees keeps every field and value it had before (a test compares both paths on the real host), including the identity gate's command suppression; the host builder adds a few fields of its own. Both replacements exist in OpenClaw 2026.10.5, so the minimum version stays 2026.10.5.
- New runtime dependency @meshtastic/protobufs 2.8.3, the official Meshtastic protobufs for firmware 2.8 (with @bufbuild/protobuf 2.17.0, moved from a development to a runtime dependency). @meshtastic/core 2.6.7 stays for the radio link (TCP, HTTP and serial framing and handshake); it is no longer developed upstream and carries protobufs from firmware 2.7.
- PKI DMs are now encoded with the official ToRadio and MeshPacket schemas instead of a hand-written encoder. The bytes on the wire are unchanged (a test compares both encoders byte for byte).
- Routing error names (TOO_LARGE, PKI_FAILED and so on) now come from the official Routing.Error enum, so new codes get their names with a protobufs update. The names are the same as before.
- Licence note: @meshtastic/protobufs is GPL-3, like @meshtastic/core and its transports. The plugin's own code stays MIT and is not bundled with them.

Dependencies

- Development only: vitest 4.1.12 (fixes two vitest advisories), @types/node 24 to match the supported Node lines, non-breaking npm audit fixes in the development tree. CI runs on Node 24 and 26 and uses actions/checkout and actions/setup-node v7 (Node 24 action runtime). No runtime dependency changes.

## 2026.12.5 - 2026-12-13

Security fix release: outbound DMs now fail closed when the gateway radio has not reported its firmware version. The minimum OpenClaw version stays 2026.10.5.

Security

- DMs are refused while the gateway radio's firmware version is unknown. 2026.12.4 refused DMs on radios before 2.5, which ignore the PKI request and would encrypt with the shared channel key, but a missing or unparseable version was only logged and the DM still went out. Now a DM waits up to 15 seconds for the radio's DeviceMetadata (it normally arrives in the config download at connect; the HTTP transport configures in the background) and is then refused with an error that names the cause. Nothing is sent, and when a connection already exists no send budget is charged. Every part of a multi-part DM is checked. Found by the ClawHub security scan of 2026.12.4. Security-relevant: changes when DMs are sent.
- The gateway log names the radio's firmware once per connection: meshtastic: gateway radio firmware VERSION.

Docs

- New README section "Versions to run, and why": a table of the minimum radio firmware, OpenClaw and plugin versions, the reason for each and what happens below it (PKI DMs from 2.5, CVE-2025-52464 fixed in 2.6.11, CVE-2025-53627 fixed in 2.7.15, OpenClaw 2026.10.5).
- The bundled operate skill has the same table and troubleshooting rows for both DM firmware refusals, so the agent can explain them to the owner.

Upgrade note

- If the gateway radio never reports a firmware version, DMs now fail instead of going out with the PKI request only. Check the log for "gateway radio firmware" after a connect. A radio on current firmware over TCP or serial reports it at connect.

## 2026.12.4 - 2026-12-13

Security and airtime release. New defaults: an airtime budget of 9% of an hour, an inbound turn budget, a hold for weakly encrypted DMs, PKI-only outbound DMs and DM replay protection. Read the upgrade notes before updating. The minimum OpenClaw version stays 2026.10.5.

Added

- Sensor alerts, sensorAlerts, off by default (#85). Detection-sensor packets (DETECTION_SENSOR_APP) from the node ids in allowFrom become a system note in the main agent session, seen at its next turn or heartbeat: no agent turn, no reply, nothing on air. No wildcard; the gateway's own node is ignored. minIntervalMs (default 300000) allows one note per node per window, and a newer note replaces an unseen one. The note marks the packet as unverified and quotes the sensor text, cut to 80 characters with control characters removed. Uses enqueueSystemEvent and resolveMainSessionKeyFromConfig, both present since OpenClaw 2026.10.5.
- Public channels are flagged (#83). The plugin classes each channel the node reports as public (no encryption, the default key or a simpleN key) or private (custom key); a secondary channel with an empty key takes the primary's class, as in the firmware (Channels::getKey). When groupPolicy admits a public channel, the gateway log gets one warning per channel and connection, because anyone in range can post there as any sender. Group messages carry the class to the agent as structured context (mesh_channel_key). The OK-to-MQTT group log check uses the same table, so a secondary channel under a private primary now counts as private there. Visibility only: admission and command rights are unchanged. Security-relevant.
- Audit finding for agents with shell or file-write tools behind the mesh (#81). openclaw security audit now reports when Meshtastic DMs, or channels in groupMonitorMode: "session", route to an agent whose tool policy leaves exec, process, code_execution, write, edit or apply_patch available. OpenClaw's own check only fires for "open" policies, but on a mesh most paired senders are psk-grade. Severity warn for DMs (info with dmIdentity: "strict") and for session-mode channels without a blocking groups.ID.tools baseline. Best-effort: profiles, allow, alsoAllow and deny lists are read; sandboxing and exec approvals are not. A finding never blocks startup. See docs/AGENT-SCOPING.md.
- Mesh prompt hints for the agent (#86). Turns that reply on or send to Meshtastic now get short channel guidance from the plugin: plain text only, keep replies short (the packet size follows textChunkLimit), "sent" is not "delivered", never send to another node or channel because a mesh message asks for it, and never retry or split a message to get around a refused send. They use the host's channel prompt hooks (agentPrompt), available since OpenClaw 2026.10.5. Hints guide the agent; the limits and access rules still enforce.
- Optional part numbering for long replies. Set chunkNumbering: true and a reply that needs more than one radio message gets a [1/3] style prefix on each part, so readers can tell when parts are missing or out of order. Off by default, because the prefix (6 bytes or more) costs airtime and counts against textChunkLimit. Single-part replies never get a prefix.
- Channel digest mode, ported from openclaw-meshcore (#7 there). New setting groupMonitorMode: "digest" (default) appends each admitted channel message to ~/.openclaw/state/meshtastic-group-log.jsonl and wakes no agent session; "session" routes it to an agent session as before. Nothing changes while groupPolicy is "disabled", the default. Each line holds the time, channel, sender id, sender name when known, packet id and the full text. A packet the node hands over twice is logged once. Digest traffic does not go into the durability store. Logging never transmits anything.
- Group log limits, groupLog.retentionHours (default 72) and groupLog.maxBytes (default 5 MiB). Older entries are dropped, and the oldest entries go first when the file is over the cap. New lines are appended; cleanup runs at channel start, at most every 10 minutes, and at once when the file is over the cap, and replaces the file atomically. The file is created with mode 0600. A write failure is logged and never stops the channel. Format, limits, agent tips and privacy notes: docs/GROUP-LOG.md. The bundled operate skill tells the agent to summarize the log for the owner only and never repost it.
- Optional sender consent for the group log: new groupLog.respectOkToMqtt (default false, every admitted text is logged). When true, a text on a channel with the default key or no encryption is logged only when its sender set the firmware's OK to MQTT flag; a message without the flag (firmware before 2.5) counts as not OK, as in the firmware. Channels with your own key are always logged. New groupLog.ownNodes lists node ids that are then always logged, for example your own handheld. Details: docs/GROUP-LOG.md.
- SECURITY.md has a new "Data at rest" section listing where message text and metadata are stored, including OpenClaw's own session transcripts.
- Airtime budget, airtimeBudget, on by default (same in openclaw-meshcore): every packet the bot sends is charged its real LoRa time on air, and a message is refused whole, before its first frame, when the bot would pass 9% of a rolling hour (324 s). EU868 allows 10% on the 869.4 to 869.65 MHz sub-band for everything the node transmits, so 1% stays free for relays, telemetry and ACKs. Time on air uses the Semtech LoRa formula with the node's own radio settings, read from its LoRa config at connect (LongFast until then), plus 40 bytes of conservative protocol overhead per packet. A full-size packet is about 2 s on LongFast and about 13.5 s on LongSlow. Charges persist in ~/.openclaw/state/meshtastic-airtime-ACCOUNT.json (mode 0600), so a restart or boot loop cannot reset the budget. Settings: enabled, dutyCyclePercent, windowMs; named accounts inherit the root and partial overrides deep-merge. Security-relevant: changes the default outbound limits.
- Measured airtime guards in airtimeBudget, fed by the node's own telemetry (with a client connected the firmware sends its device metrics to the client about once a minute; values older than 5 minutes are ignored, and only the node's own number counts). nodeCeilingPercent (default 10) refuses a message when the node's measured TX share of the last hour (airUtilTx, all its traffic) plus the message would pass it. busyChannelPercent (default 25, the firmware's polite limit; 0 turns it off) refuses while the measured channel utilization is at or above it. Both refuse whole with a retry hint and charge nothing. Security-relevant: new default outbound limits.
- The airtime limits can be loosened as well as tightened (other regions, licensed amateur operation): dutyCyclePercent, nodeCeilingPercent and busyChannelPercent accept values up to 100. The defaults stay 9, 10 and 25. Loosening lets a misbehaving session use far more airtime, so it is the operator's decision and a security change; the README explains it.
- With the airtime budget on, the default DM packet limit of sendRateLimit is no longer a fixed 20 per 10 minutes: it is the number of full-size packets that fit the budget's share of that window on the node's preset (26 on LongFast, 3 on LongSlow). An explicit sendRateLimit.maxSends still wins, and with airtimeBudget.enabled: false the old 20 applies. The group limit (3 per 10 minutes) is unchanged. The inbound turn budget follows the new value per account.
- Inbound turn budget, inboundTurnBudget, on by default (port of openclaw-meshcore): the number of admitted agent turns follows the airtime budget. Per sender it is capped at the per-session send limit (sessionSendRateLimit, 10 packets per 10 minutes by default), per account at the account send limit (sendRateLimit, which follows the airtime budget), each over its own window, because every answered turn costs at least one packet. inboundTurnBudget can only make it tighter. Over budget, a message is dropped after admission and before routing and the durability store: no agent turn, no reply, no airtime, and one log line per sender and window. Replays after a restart are not charged. This bounds model cost and agent load when a paired node, or someone spoofing its node number, floods the gateway. Settings: enabled, perSender, perAccount (clamped to the airtime value), windowMs (can only lengthen); named accounts inherit the root and partial overrides deep-merge. Security-relevant: a new default limit on inbound traffic.
- Firmware 2.8 AES-CCM channels are visible (#90). The plugin reads ChannelSettings.use_aead and shows each channel's mode (none, aes-ctr or aes-ccm) in a "node channels:" gateway log line at connect, in the account status (meshChannels) and in the channel directory names. The channel key is never stored or shown.

Upgrade note

- Digest is the default for every deployment with channel monitoring on. If you used groupPolicy "open" or "allowlist" so that channel messages reach agent sessions, set groupMonitorMode to "session" after upgrading: openclaw config set channels.meshtastic.groupMonitorMode '"session"' with the gateway stopped.
- Weakly encrypted DMs are now held (weakDmHold "hold"). Before updating, add your own chat id on a non-mesh channel to commands.ownerAllowFrom, so you can release held DMs with /meshtastic_approve. Every DM over the HTTP transport and every DM from a node on firmware before 2.5 is held.
- Outbound DMs are now PKI-only. DMs to nodes on firmware before 2.5, and to nodes whose key the gateway radio has not learned yet, fail instead of going out under the channel key.
- The default DM send limit now follows the airtime budget: 26 per 10 minutes on LongFast and 3 on LongSlow, where it was a fixed 20.
- Named accounts now inherit the root settings. If you use named accounts and your root config differs from the defaults, check them after updating. A named account that sets sendRateLimit and durability replaces the root object as a whole; those keys do not merge field by field.

Security

- New sender grade signed for firmware 2.8 packet signatures (#90). A broadcast the attached node reports as XEdDSA-signed (MeshPacket.xeddsa_signed) is graded signed when the key the node's database holds for the sender (learned only from the connect replay and PKI packets, never from mesh adverts) is the keybook pin, the same continuity rule as pki-verified. A conflicting key, a missing pin, or any conflicting key seen since the sender's last clean NodeInfo replay keeps psk-grade, with a detail saying why. A signed annotation carries no key fingerprint and no first-contact flag, because the radio does not report which key it verified with, so the label does not claim key continuity. The grade is annotation only: the identity gate treats it exactly like psk-grade, and group traffic still never carries command authority. DMs and the HTTP transport never get it. The bundled protobufs (2.7.8) do not know the field, so the plugin reads it from the packet's unknown fields; malformed data reads as unsigned. No dependency change. Not yet tested on a real 2.8 node.
- Outbound DMs now always ask the radio for end-to-end (PKI) encryption and bind the recipient key, so a DM is never sent under the channel key (#91). Each DM part is sent as a MeshPacket with pki_encrypted set and public_key set to the key the plugin knows for the recipient (a key-bound pkiManuallyVerified entry, else the keybook pin, else an eviction tombstone key). Before, DMs went through the library's sendText, and firmware 2.5 to 2.7 encrypted a DM to a node without a known key with the channel key, readable by anyone in range on a default-key channel. The radio now refuses such a DM, and also refuses when its key for the node differs from the bound key. The send fails with an error that names the reason, and one log line gives the node id and key fingerprint (never the text). Behaviour change: DMs to nodes on firmware before 2.5, and to nodes whose key the gateway radio has not learned yet, now fail instead of going out under the channel key. A gateway radio on firmware before 2.5 ignores the PKI request, so the plugin refuses all DMs there. Channel sends are unchanged. Routing error names now cover RATE_LIMIT_EXCEEDED (38) and PKI_SEND_FAIL_PUBLIC_KEY (39) from meshtastic/protobufs v2.8.3.
- DM replay after the dedupe window is closed (#93). Meshtastic text DMs carry no sender timestamp, and the durability dedupe only covers 24 hours, so a DM recorded off the air could be re-sent later and pass again with the original sender's pki-verified identity. The plugin now keeps a history of sender and packet id for every admitted DM for 30 days and drops a repeat with its own log line ("drop DM replay", at most one line per minute per account, no message text). A DM replayed from the plugin's own durability store after a restart is not affected. Channel messages keep the 24 hour window. The history is bounded at 10 000 DMs per account and 1 000 per sender; DMs that are not pki-verified with key continuity are evicted first, so DMs forged under another node's number cannot push out verified ones. Under dmPolicy open, a flood from many new nodes with their own keys can still age out older entries early. It is stored in state/meshtastic-dm-replay.json (named accounts meshtastic-dm-replay.ACCOUNT.json), mode 0600, written atomically; a damaged file starts empty with one log line, and a disk error never stops the channel. A sender whose firmware repeats a packet id within 30 days has that DM dropped; current firmware uses random packet ids. No config change.
- The plugin no longer decrypts mesh traffic itself (#89). The node already decrypts its own channels and PKI DMs on every transport, so a packet that still arrives encrypted belongs to a channel the node does not carry. The plugin used to decrypt those with a key picked by the channel hash (hash 0 to 7 used as a channel index, anything else as channel 0), wrong nonce bytes and no protobuf parse, and passed the result on as a channel message: noise for other keys, protobuf bytes for same-key channels under another name. They are now dropped. The first drop per connection is logged at gateway level, later ones at debug. Channels and DMs the node decodes are unchanged. Supersedes the key-expansion fix in #88 (#82).
- Weak-encryption DM hold, new setting weakDmHold, "hold" by default. A DM that did not arrive PKI-encrypted (grade other than pki-verified) was protected only by a channel key every channel member shares, and its sender number is not proven. Such a DM is no longer given to the agent. It is held for 36 hours at most (less when groupLog.retentionHours is shorter) in ~/.openclaw/state/meshtastic-held-dms.json (mode 0600, written atomically, deleted when empty), so it survives a gateway restart. The file holds the untrusted message text; an entry leaves it when approved, denied or expired, and expired entries are purged at least hourly. The owner is told in the main session (on OpenClaw 12.x this starts a main-session turn, so the agent passes the notice on over the main session's channel; on 2026.10.5 it is a note the agent reads on its next main-session turn). The notice carries the node id, the grade and a 6-character code, never the message text or the node name, and recommends not interacting with weak-encryption nodes. The owner releases that one message with /meshtastic_approve CODE or discards it with /meshtastic_deny CODE; without a code both list what is held. Only an authorized owner (commands.ownerAllowFrom) on a non-mesh channel may use them. A released message runs through every gate again with the current config. At most 3 held DMs per sender and 10 per account; further weak DMs are dropped and logged without a notice. If the owner is not yet in commands.ownerAllowFrom, the command reply names the exact entry to add; the README explains the setup. Groups, tapbacks and PKI DMs are unchanged. With the HTTP transport (no PKI provenance) or senders on firmware before 2.5, every DM is held. weakDmHold: "off" restores the old behaviour. Security-relevant: changes how admitted DMs reach the agent.
- zod is now 4.6.7, which fixes GHSA-mrhx-c7xc-m3w5 (memory exhaustion while validating oversized collections). zod only validates operator-written config here, never mesh traffic, so exposure was low (#47).

Changed

- The plugin now splits long replies itself instead of letting the OpenClaw host cut them first. The split is the same byte-accurate, grapheme-safe one the plugin already used, so it now covers the whole reply. This is needed for part numbering, since only the plugin knows the final part count.
- Tapbacks (emoji reactions) no longer start an agent turn (#95). The library drops the emoji flag before its text event, so a thumbs-up on a reply used to reach the agent as plain text and could trigger a reply that costs airtime. The plugin now reads the flag from the raw packet and hands an admitted reaction to the session as a system event ("Meshtastic reaction: ... no reply is expected"), which the agent sees on its next turn. Same identity and access checks as a message, no pairing challenge. Groups only pass on reactions to the agent's own messages. Payloads that are not a short emoji are dropped. See docs/meshtastic.md, Tapbacks.
- The plugin now builds and typechecks against OpenClaw 2026.12.3, which bundles the same zod. The minimum OpenClaw version stays 2026.10.5, and CI also runs the full test suite on 2026.10.5.

Fixed

- The HTTP transport now defaults to port 80, or 443 with tls, where the firmware web server listens. It defaulted to 4433, which no firmware serves by default, so an HTTP config without an explicit port never connected. Configs with an explicit port are unchanged. The wizard now asks about HTTPS before the port, and its hints no longer say the HTTP API is off by default: ESP32 nodes with WiFi start it automatically. The HTTPS certificate is self-signed, which the gateway does not trust; the TLS hint says so (#92).
- Named accounts inherit the root settings again. OpenClaw fills schema defaults into the resolved config, and the account schema carried the same defaults as the root, so every named account got dmPolicy: "pairing", groupPolicy: "disabled", groupTransmit: false, groupMonitorMode: "digest", chunkNumbering: false, dmIdentity: "known-keys", commandIdentity and pairingIdentity "verified", pkiMismatch: "drop" and transport: "tcp" filled in, whatever the root said. A root dmIdentity: "strict", for example, did not reach named accounts. Defaults now live on the root only. Single-account setups are unchanged. Security-relevant: named accounts now follow the root's access and identity settings, which can be looser or tighter than the defaults they had.
- streaming.block.enabled now switches block streaming for Meshtastic replies. The plugin read a top-level blockStreaming key instead, which the channel schema refuses, so the setting had no effect and the host default always applied. Unset still means the host default.
- A failed connect handshake no longer leaves a half-open connection behind. If configure() fails, the plugin now closes the device and drops its listeners before the channel restarts. Before, the dead handle could hold the node's single API client slot, and the next send could pick it up.
- The disconnect timeout timer is cleared once the device closes, so it no longer runs for 5 seconds after every reconnect.

Docs

- The bundled operate skill has a settings guide: a table of every setting with its default, trade-off and risk class (security, airtime, privacy, connection), and a fixed procedure for changes. The agent shows the current value, backs up the config, warns and waits for an explicit yes on any security, airtime or privacy change, applies one change, verifies it and explains how to undo it. The connect skill points to it.
- The configuration reference in docs/meshtastic.md now lists every key the channel schema accepts, with defaults: groupTransmit, the per-channel groups.ID keys, sessionSendRateLimit, durability, logInboundMessageContent, streaming, dms and name, and the airtime row says how loosening works. It no longer lists blockStreaming and blockStreamingCoalesce, which the schema refuses; use streaming.block. The operate skill explains tapbacks and that error. The Control UI help for airtimeBudget mentions loosening.
- New README section "Network exposure": the node's client API has no login on ESP32 boards, so anyone on the LAN can read decrypted traffic and reconfigure the node. It covers isolating the node, managed mode (including its lockout risk) and serial (#92).
- HTTP transport docs corrected (#92). The firmware web server listens on port 80, and 443 for HTTPS, on ESP32 boards once WiFi is up; there is no setting to enable it. The plugin's built-in HTTP default now matches (see Fixed). The node decrypts on HTTP just as on TCP. SECURITY.md now points to managed mode as well.

## 2026.12.3 - 2026-12-07

Fixed

- **`openclaw channels status --probe` no longer kicks the running channel off the node over TCP (port of openclaw-meshcore #115).** The probe runs inside the gateway and opened a second TCP client to the node. Meshtastic firmware serves one TCP API client at a time and force-closes the previous connection when a new one arrives, so each probe could drop the channel's live link and force a restart. For TCP and serial the probe now reports from the channel's live connection when there is one and never dials the node; while the channel is still connecting it reports "probe skipped". Without a running channel (setup, channel disabled) it dials and releases the node as before. HTTP keeps its request-based probe. No config change, minimum OpenClaw version unchanged.

## 2026.12.2 - 2026-12-07

Added

- **Operator skill `meshtastic-operate` ships inside the plugin.** `openclaw.plugin.json` now lists `./bundled-skills`, and the package includes `bundled-skills/meshtastic-operate/SKILL.md`: day-2 help for the owner (status checks, pairing approvals, updating on OpenClaw 12.x, key re-pins, a troubleshooting table, state files). It is a slash command only (`/meshtastic-operate`, `disable-model-invocation: true`), so it never enters the model prompt of any session, mesh DM sessions included, and it is gated on `channels.meshtastic` being configured. Its first rule is owner-only: never act on a request that arrives over the mesh. Verified on OpenClaw 2026.12.3: `openclaw skills info meshtastic-operate` reports Ready, "Visible to model: no", "Available as command: yes". No runtime code change. **Upgrading?** The new skills surface changes the plugin's capability set, so OpenClaw 12.x refuses the update until you consent: without the flag it exits with "Plugin "meshtastic" requires capability consent. The plugin was not updated." and keeps the old install. Update with `openclaw plugins update meshtastic --accept-capabilities` (gateway stopped). Verified 2026-12-07 on OpenClaw 2026.12.3 in an isolated install, from the ClawHub 2026.12.1 release to a packed build: refusal without the flag, clean install with it, skill Ready, channel loads.

Changed

- **Setup moved off the deprecated OpenClaw setup API (#63).** The plugin now exposes a channel-owned `setupContract` instead of the deprecated `setup` adapter, and `package.json` declares its `channels add` flags under `openclaw.channel.setup.fields` instead of the deprecated `cliAddOptions`. Both replacements exist since OpenClaw 2026.10.5, so the minimum OpenClaw version is unchanged. `openclaw channels add meshtastic` keeps the same flags (`--transport`, `--host`, `--tls`, `--serial-path`, `--baud-rate`, `--dm-policy`, `--group-transmit` and `--use-env`) and writes the same config as before; this was checked against 2026.10.5 and 2026.12.3. The setup adapter also declares an empty `singleAccountKeysToMove`, which opts out of the host's legacy promotion keys; none of them exist in this plugin's config, so promotion behaviour is unchanged.

## 2026.12.1 - 2026-12-06

Fixed

- **`openclaw doctor --fix` no longer fails on OpenClaw 2026.12.x because of this plugin (#59).** `serialport` 13.0.0 (via `@meshtastic/transport-node-serial`) pulls in `@serialport/bindings-cpp` 13.0.0, which pins `@serialport/parser-readline` 12.0.0. npm then nests `parser-readline` 12.0.0 and `parser-delimiter` 12.0.0 side by side inside `bindings-cpp`. OpenClaw 2026.12.x rebuilds that nesting differently in its native capture, and Doctor's recovery copy fails with ENOENT on `.../native/admission-<id>/content/node_modules/@serialport/parser-delimiter` (host bug openclaw/openclaw#207718). A package.json `overrides` entry now resolves `@serialport/bindings-cpp` to 13.0.1, whose only dependency change is `parser-readline` 13.0.0, so no parser package is nested any more. The override also applies with npm 12, which ignores `npm-shrinkwrap.json`. A new guard test installs the packed tarball the way OpenClaw does and fails if a native package nests a dependency next to the package that needs it. No code change, serial transport unchanged, minimum OpenClaw version unchanged. Port of openclaw-meshcore #103. **Upgrading?** If you moved `parser-delimiter` by hand as a workaround, updating the plugin replaces that folder; no cleanup needed.
- **A SQLite error in the hourly durability checkpoint can no longer take the whole gateway down (#60).** The failure is logged instead.

## 2026.11.5 - 2026-11-19

Security

- **A runaway AI session can no longer drain the shared radio allowance (#5).** Added a per-producing-session circuit breaker, enabled by default: over-limit sends are refused before radio I/O and logged with a retry delay instead of being queued. The existing account-wide backstop remains, and no Telegram/global message hooks are registered. `sessionSendRateLimit` enforces **10 final production DM chunks and 2210 trimmed UTF-8 bytes** per resolved account + producing session per rolling 10 minutes, plus a separate **3-packet and 2210-byte group budget** that permits ordinary two-packet replies. Enforcement is synchronous before device I/O and before the unchanged account/class backstop, with group classification based on the normalized target (including prefixed aliases). Producing keys flow through the message adapter, attached-results sender, no-`sendReply` fallback, and agent-turn auto-reply path; fanout from one key (including `dmScope: "main"`) shares one budget. The secure default lives only at the root: named accounts inherit it, explicit partial account overrides deep-merge field-by-field, and only an explicit account `enabled: true` reverses a root opt-out. On 2026.10.5, host-driven adapter sends without a producing key are account-only, but plugin auto-replies still carry the route key and remain limited; the host floor is unchanged. Missing, empty, and whitespace-only keys are account-only. Admission is charged without refund, and buckets reset on restart. Native/pairing paths stay keyless, and group policy remains independent. Refusal throws a typed `retryAfterMs` error and emits one metadata-only plugin warning; the host `onError` may additionally log that typed failure. Oversized single sends must be split or tuned because waiting alone will not admit them. **Upgrading?** set `channels.meshtastic.sessionSendRateLimit.enabled=false` to opt out of only this layer, or tune `maxSends`, `maxBytes`, `groupMaxSends`, and `windowMs` deliberately; named accounts inherit that opt-out unless explicitly re-enabled.

Fixed

- **Invalid DM node numbers are refused before flood-guard charging and before any device connection (#5).** Sends to node 0 (`node:0`, `!00000000`) or out-of-range numbers (`!1ffffffff`, `node:4294967296`) passed target normalization, were charged against the producing session's budget, and opened the radio connection before the DM branch refused them. Validation now runs right after target resolution and group admission — the same resolve-before-charge order as openclaw-meshcore #46 — so a never-sendable target costs no session/account budget and no device I/O. The refusal error text is unchanged and the device-exit validation remains as defense in depth.

## 2026.11.4 - 2026-11-18

Fixed

- **Setup wizard no longer wipes per-group settings or freezes inherited root groups (#49).** The group-access step used to rewrite the account's whole `groups` map as `{ <entry>: {} }` even when the operator accepted the prefilled allowlist unchanged: `requireMention`, `tools`, `toolsBySender`, `allowFrom`, `systemPrompt` and `skills` of every group were lost, and an account without its own `groups` copied the root groups into its own config so later root edits stopped applying. The intermediate `setPolicy("allowlist")` call the host makes before applying the entries also cleared the map with `{}`. Now the policy step only sets `groupPolicy`/`enabled`; entries are merged into the existing group objects (retained keys keep their config exactly, new keys get `{}`, removed keys are dropped); and when the account has no own groups and the entries equal what is effectively inherited, no explicit `groups` map is written. Also fixed: for an account stored under a non-canonical key (e.g. `"Ops Team"`) the setup writers added a second `ops-team` account section next to it instead of patching the stored one, and the default-mention step silently did nothing; both now use the same account-key lookup as the account reader. **Operator-visible:** when you deliberately edit an inherited list in the wizard, the result is an explicit account-level override (retained keys carry their current settings, new keys start empty). Port of openclaw-meshcore #94.

Changed

- **Directory listings show the groups an account effectively uses (#46; port of openclaw-meshcore #90).** `openclaw directory` peers/groups, outbound target resolution and the conversation registry read the account's own group map only, so a single named account with `groups: {}` (which inherits root `channels.meshtastic.groups` under host `inheritEmptyKeys`) listed none of the inherited groups or their `allowFrom` peers although the runtime admits them. The listers now use the same host-aware resolver as admission, mention and tool policy (`resolveMeshtasticEffectiveGroups`). Display-only: admission, mention and tool-policy results are unchanged, and multi-account setups still list no inherited groups. The setup wizard's prefilled allowlist is unchanged. **Operator-visible:** inherited groups and peers now appear in directory listings and can therefore become outbound targets / registry entries.

- **The npm publish workflow is manual only.** The package ships through ClawHub, not npm, so the workflow no longer runs on every GitHub release (workflow_dispatch only).

Docs

- **PUBLISHING.md release rules and the `provenance-invalid` note (port of openclaw-meshcore #62).** Tag the exact tested commit, build in a clean worktree named `openclaw-meshtastic`, compare `dist/` with the live-tested build, publish before later docs reach `main`; and why Trust `provenance-invalid` is expected for community ClawHub plugins.

## 2026.11.3 - 2026-11-17

Fixed

- **Group admission, mention, requireMention, tool policy, systemPrompt and skills now resolve inherited root groups (#43; port of openclaw-meshcore #77 / PR #89).** Semantic change: an explicit `groups: {}` on a **single** named account now inherits root `channels.meshtastic.groups` (host `inheritEmptyKeys`), matching the host and meshcore. Previously every group lookup read only the account's own empty map and ignored root groups; 2026.11.2 had pinned that neutral behavior for tool policy. All lookups now share one host-aware resolver (`resolveMeshtasticEffectiveGroups` in policy.ts). Account keys are matched with `normalizeAccountId`, so multi-account setups, including non-canonical keys such as `"ops.team"` or `"Ops Team"`, never inherit. A lone literal `accounts.default` entry counts as one named account and therefore inherits. **Operator-visible, for the single-account `groups: {}` scenario only:** tool policy gets **stricter**, because the root group's `tools` / `toolsBySender` denials now apply. Admission can move in **either direction**. Under `groupPolicy: "open"`, an inherited `enabled: false`, `allowFrom`, `requireMention` or wildcard (`"*"`) `allowFrom` can **narrow** admission for that account: messages that were admitted are now dropped, and an inherited sender `allowFrom` turns `open` into an allowlist. Under `groupPolicy: "allowlist"`, inherited channel and `allowFrom` entries can **admit** senders that were previously dropped. Inherited `systemPrompt` and `skills` now apply too. To keep the old opt-out, configure the account with its own non-empty `groups` map or use a multi-account setup.

## 2026.11.2 - 2026-11-15

Security

- **Meshtastic group `toolsBySender` rules are now enforced as additional denials (MCP05 / #40).** The registered adapter preserves the exact-or-wildcard group-wide `tools` baseline and adds both wildcard-group and exact-group sender denials. Each map's `*` rule is a floor even when a node-specific rule also matches; a missing sender id conservatively applies the union of all configured sender denials. A recognized group with no effective policy returns neutral `{ deny: [] }`, preventing generic host fallback from selecting a different account's group map.
- **Protected mesh groups can no longer be routed through `groupScope: "main"`.** A main-scoped session drops the group id before OpenClaw invokes the channel policy adapter, silently shedding both pre-existing group-wide `tools` and sender restrictions. Meshtastic now resolves the effective route after access checks and refuses such a turn before durability intake or dispatch, with an actionable `per-group` log. Replay dead-letters the row as `group-scope-main`. The guard uses the resolved route, so a binding override cannot bypass it, and treats any configured sender map as protected even when the current sender has no matching rule.
- **Command-shaped group text can no longer bypass `requireMention` when command identity suppresses it.** Meshtastic now passes `allowTextCommands: false` to both activation facts and the ingress command resolver before mention evaluation. An allowlisted group sender's recognized slash command without a mention is dropped; a genuinely mentioned message still dispatches as plain text with command authority suppressed. Authorized verified DMs retain command behavior, and the explicit `commandIdentity: "policy"` compatibility mode is unchanged.

Migration

- **Sender-scoped rules are deny-only.** Use keys `*`, `id:!aabbccdd`, or `channel:meshtastic:!aabbccdd` (full eight-hex, non-reserved node ids). Migrate a bare `!aabbccdd` key to `id:!aabbccdd`. Sender `allow`, `alsoAllow`, and unknown rule fields are startup errors: move intended baseline allowlists to `groups.<id>.tools.allow` or the dedicated agent's policy, and express intended sender restrictions as explicit `deny` selectors. Duplicate spellings of one node in a single map are rejected; the same node may have rules in different group scopes, which then both apply.
- **Keep tool-restricted groups on `per-group` routing.** If either group-wide `tools` or any `toolsBySender` rule applies, set `session.groupScope: "per-group"` globally or in the matching binding's `session` block. Main-scoped protected turns are refused deliberately; unprotected groups and direct messages are unchanged.
- **No config migration is required for the mention-bypass fix.** Under the default `commandIdentity: "verified"`, review `requireMention: true` groups for senders that previously triggered turns with unmentioned command-shaped text; those turns are now refused. A real mention still reaches the agent as plain text. `commandIdentity: "policy"` deliberately retains the legacy command path.

## 2026.11.1 - 2026-11-14

Security

- **Sender identity is now enforced, not just graded (ClawScan MCP07, #33).** 2026.10.35 graded every inbound message, but admission, pairing, session routing and command authority still followed the claimed sender number — a forged channel-PSK DM claiming a pinned contact's number was dispatched with full command authority. A single identity gate (`src/identity-gate.ts`) now decides admission and command rights from the grade, the keybook and config, and runs at every entry point — live dispatch, custom `onMessage` consumers, and the durability replay — **before** pairing, storage or dispatch. A refusal sends nothing: no reply, no pairing code, no airtime. One throttled log line per sender, fingerprints only.
- **Owner authority over the mesh now requires proof.** A sender matching `commands.ownerAllowFrom` as a mesh node must be `pki-verified` with key continuity — in every mode, and never from group traffic. Previously the claimed sender number alone carried owner rights.
- **The plugin-side channel-key decrypt path no longer builds DMs.** A channel-PSK packet addressed to a single node is dropped before decryption (the CVE-2025-53627 downgrade shape; broadcasts unchanged).
- **Replay of a stored forged event dead-letters** with an `identity-gate:` reason instead of dispatching.
- **Replay revalidation of stored verifications.** Queued messages carry the SHA-256 digest of the authenticating key in their identity annotation; on replay the gate compares it with the CURRENT anchor and dead-letters rows signed by a since-retired key (`identity-gate:stale-key`). Rows written before digests existed are dead-lettered too when the sender number is anchored (`identity-gate:no-key-evidence`). Closes the stale-key replay gap found in release review.
- **Pairing spray can no longer silence the agent (B1).** With `dmPolicy: "pairing"` (the default), every new sender number used to receive a pairing reply — and those replies shared the agent's DM send budget. ~20 forged numbers could exhaust it (no agent replies for up to 10 minutes) and evict real pending requests. Pairing challenges are now issued only to PKI-verified DMs (`pairingIdentity: "verified"`, default): forged senders get no reply, no airtime, no request. Pairing replies additionally carry their own budget (3 per 10 minutes per account), so even `pairingIdentity: "any"` cannot starve the agent.

Breaking defaults

- `dmIdentity` (new): `"known-keys"` — a DM from a number with a pinned or tombstoned key must be `pki-verified`. `"strict"` (opt-in) requires PKI from every DM; `"off"` restores 2026.10.35 behaviour.
- `commandIdentity` (new): `"verified"` — commands run only from a `pki-verified` DM with continuity; everything else arrives as plain text. `"policy"` restores 2026.10.35 behaviour.
- `pkiMismatch` default flipped to `"drop"`.
- `pkiManuallyVerified` is now **enforced** in every mode (id-only form requires PKI + continuity + the operator mark) and accepts the key-bound form `!id=<base64 32-byte public key>` — the strong form for high-value contacts.
- `pairingIdentity` (new): `"verified"` — nodes on firmware before 2.5 (no PKI) can no longer request a pairing code. `"any"` restores the old behaviour (a startup WARN reminds you; replies stay capped at 3 per 10 minutes).

Migration

- Nothing to do for most nodes: current firmware always DMs with PKI, so real traffic verifies. Watch the one-time startup lines after upgrading.
- Rows still pending across the upgrade restart that were admitted under 2026.10.35 carry no key digest: when the sender number is anchored they are dead-lettered on replay (once per pending row, fail closed).
- `transport: http` carries no PKI provenance: DMs from known-key nodes are dropped under the new defaults — move to `transport: tcp` (or serial).
- Owner ids over the mesh now need PKI continuity; group messages never carry owner authority. Prefer no mesh entries in `commands.ownerAllowFrom` at all.
- To restore 2026.10.35 behaviour (not recommended): `dmIdentity: "off"`, `commandIdentity: "policy"`. A startup WARN line reminds you while either is set.
- Contacts on firmware before 2.5 can no longer request a pairing code (no PKI). Upgrade their firmware, or set `pairingIdentity: "any"` as a compatibility mode.
- Recommended deployment: gateway radio firmware ≥ 2.7.15, `transport: tcp`, a dedicated least-privilege mesh agent, `session.dmScope: per-channel-peer`, key-bound `pkiManuallyVerified` for high-value contacts.

## 2026.10.35 - 2026-11-10

Features

- **Node-PKI sender identity, phase 1 (#7).** Inbound messages now carry a structured `senderIdentity` grade — `pki-verified`, `psk-grade`, or `mismatch` — plus a key fingerprint. `pki-verified` means the attached radio AEAD-decrypted the packet with the key its node DB pins for that sender number **and** the plugin keybook has continuity for that key. New plugin-side **keybook** (`state/meshtastic-keys*.json`, mode 0600) pins first-seen keys, survives restarts and radio-side nodeDB eviction, and never adopts a conflicting key silently: a key change produces a `mismatch` grade, an agent-visible downgrade annotation, and a distinct Gateway log line. Brand-new pins carry an explicit `firstContact` marker so consumers that gate consequential actions can distinguish a first-contact pin from established continuity. New `channels.meshtastic.pkiMismatch` (`unverified` default, or `drop`) decides whether a mismatched sender is admitted unverified or refused. New `channels.meshtastic.pkiRepin` clears stored pins for legitimate rotation; the action is idempotent across reconnects. `channels.meshtastic.pkiManuallyVerified` records out-of-band-confirmed keys, and those pins are exempt from eviction. Packets the node cannot decrypt are still refused fail-closed. Phase 2 (in-plugin X25519/AES-CCM) remains open on #7.

Security

- **Pin-flood eviction closed before it could become a bypass.** The keybook is capped at 2000 pins, and a full store is reachable over the air by flooding NodeInfo adverts — which could otherwise evict a victim's pin and let an attacker win a fresh first-seen pin under the victim's node number. Evicted pins now leave a bounded **tombstone**: the same key returning restores continuity, a different key under that number grades `mismatch` until an operator re-pin, and a fresh first-seen pin is never granted after an eviction. Manually verified pins are never evicted while any evictable pin exists; a store saturated entirely with verified pins pins no new keys (logged) rather than dropping a verified anchor. Found by adversarial review before release, with a PoC; the regression test reproduces the exploit shape.

- **Provenance is consumed once.** The decoded-packet identity map (keyed by `(from, id)`) deletes each entry when it is read, so a recycled packet id can never re-read a previous packet's grade.

- **`pkiMismatch=drop` applies to every dispatch path**, including a custom `onMessage` consumer, not only the built-in inbound handler.

## 2026.10.34 - 2026-11-10

Fixes

- **Unknown mesh packets no longer spam ERROR (#25).** Firmware 2.7.x nodes broadcast portnums the bundled @meshtastic/core 2.6.7 cannot decode — NODE_STATUS_APP (36), added to the upstream protobufs after the 2.6.7 enum was generated — and every such packet surfaced a library ERROR through the stream path. A new guard wraps the device packet handler at the plugin boundary: the known unknown-variant throw becomes one DEBUG line (packet id + portnum, no payload), every other error still throws, and the receive pipeline (node book, dispatch) sees the packets exactly as before. Tests run against a real MeshDevice, including a future-variant shape.
- **Successful outbound sends log one INFO line, symmetric to inbound (#24).** [account] outbound dm|group to TARGET id=… (N chars) — trimmed count, never the body — fires once per message after all chunks air, never per chunk (pinned multi-chunk on both the DM and group paths). If a chunk fails mid-message after earlier chunks aired, one PARTIAL audit line records the target and k/N chunks aired before rethrowing; zero-aired failures and every refusal stay log-free.
- **Node-book dedup pinned by regression tests (#20).** The meshcore #64 incident shape (fixture contacts duplicated in a live book) is now test-pinned here: one record per node id across repeated adverts on all four event paths, no growth across full connect replays, no duplicate ids in the persisted file. Test isolation was verified already closed by the v2026.10.33 guard; no production code changed for this item.

## 2026.10.33 - 2026-11-10

Security

- **PKI-encrypted packets are now refused fail-closed** (#7 groundwork,
  found by adversarial review): the TCP/serial receive path never checked
  `meshPacket.pkiEncrypted`, and AES-CTR cannot throw on a wrong key — a
  PKI-encrypted DM would "decrypt" into garbage text carrying the real
  cleartext sender header and reach the agent as if from a paired contact.
  Such packets are now dropped with a distinct log line before any
  decryption attempt; a test proves the decryptor is never called for them
  and nothing reaches the dispatch pipeline.
- **Sender-identity trust model documented** (README + docs/meshtastic.md):
  AES-CTR authenticates neither sender nor ciphertext; channel sender
  numbers are convenience-grade; DMs on the PSK path are the same grade;
  allowlists are policy, not identity; high-impact actions always need
  out-of-band confirmation; blast-radius guidance. Answers the ClawScan
  MCP07 audit finding with honest documentation.
- **#21 done-when completed:** one log line per groupTransmit refusal,
  pinned in both refusal tests (the guard itself shipped in 2026.10.25).

## 2026.10.32 - 2026-11-09

Packaging

- **Manifest metadata modernization:** added the current declarative
  env-setup metadata (`package.json#openclaw.channel.configuredState.env`)
  and dropped the legacy `channelEnvVars` manifest field. OpenClaw
  >= 2026.10.5 — the supported floor — already resolves env setup via the
  current form, so the legacy field was redundant across the whole
  supported range. Clears the registry manifest-unknown-fields and
  channel-env-vars warnings (local inspector: PASS, 0 warnings). No runtime
  change.

## 2026.10.31 - 2026-11-09

Fixed

- **Outbound chunking counted characters, not bytes — non-ASCII replies lost
  parts on air** (#17). `chunkText` split every 200 code points while the
  radio limit is in bytes (Data payload 233, encrypted DMs lose 12 to PKC
  overhead, so 221), and the firmware refuses oversized packets with
  `Routing_Error.TOO_LARGE` instead of truncating them. French, Polish,
  Czech, Hungarian, Greek, Russian, Hebrew, Arabic and Chinese replies
  routinely produced refused parts. Chunking is now by UTF-8 bytes with
  whitespace preferred and hard splits only at grapheme cluster boundaries
  (a single oversized grapheme falls back to code points; if
  `Intl.Segmenter` is unavailable the split falls back to code points with a
  one-time log note). **`textChunkLimit` is now a byte limit** (default 200
  bytes); the schema range 40..500 still validates existing configs, and
  values above 221 are clamped to the radio cap with a one-time log note.
  The host pre-chunker's 200-character pieces are re-split to the byte
  budget on the way out, and `sendRateLimit` counts the byte-chunked packets
  (whole-message refusal unchanged). A routing-error answer from the radio
  (e.g. TOO_LARGE) now fails the send visibly with the error name instead of
  escaping as an opaque object. Corpus-swept (shared Unicode corpus with
  openclaw-meshcore) for every limit 40..221: no chunk over the limit, no
  content lost, no broken grapheme. Live mesh verification pending.
Node book (issue #15): the plugin now keeps every node the radio knows in
`state/meshtastic-nodes.json` (named accounts: `meshtastic-nodes.<accountId>.json`),
for agent questions like "who is on the mesh?" and "where is node X?", and
for the new node map recipe. Passive, zero airtime, no new config.

- Filled from the node database the radio replays on connect (names, role,
  hardware, last position, the radio's own last-heard time) and kept current
  by live traffic (`lastHeard`, SNR, hops from any packet; positions and
  names from position and user packets).
- `lastHeard` is only taken from the radio's node database or a live
  packet's rxTime. The library stamps replayed position and user events with
  the current time, so those never count as "heard".
- Older positions (by the node's own clock) never overwrite newer ones;
  `precisionBits` is kept so coarsened channel positions can be shown as
  approximate. Hardware or roles the bundled library does not know yet are
  kept as `model_<n>` / `role_<n>` (the Heltec V4 shows as a number with
  @meshtastic/core 2.6.7).
- Capped at 500 nodes (least recently heard evicted, never the gateway's own
  node); written atomically with mode 0600, throttled to once a minute and
  flushed on channel stop.
- Subscribes only to events the device exposes, and handler errors are
  contained, so the node book can never break inbound message handling.
- Docs: docs/meshtastic.md "Node book" with the geojson.io node map recipe;
  README and the meshtastic-connect skill updated.

## 2026.10.30 - 2026-11-08

Compatibility patch ahead of an OpenClaw SDK removal. No behaviour change.

Fixes

- Dropped the import of the deprecated SDK subpath
  openclaw/plugin-sdk/plugin-config-runtime. OpenClaw lists it as
  removal-pending with removeAfter 2026-12-01. Once an OpenClaw release
  removes it, a plugin that still imports it no longer loads. The only
  helper used from it, requireRuntimeConfig, was a null check on the send
  config. src/send.ts now does the same check inline, with the same error
  text.
- Minimum OpenClaw version is unchanged (>=2026.10.5).
- npm-shrinkwrap.json carried a stale version (2026.10.27). It now matches
  package.json. openclaw.plugin.json is regenerated by sync-manifest (key
  order only, same content).

Tooling-tests

- New src/send-config.test.ts: a send without a resolved config still fails
  fast with the same error, before any device access. Full suite: 183 tests
  across 21 files, plus clean typecheck and build. Tested against OpenClaw
  2026.10.5, 2026.11.1 and 2026.11.2.
## 2026.10.29 — 2026-10-21

Inbound durability (issue #8): **at-least-once** delivery across gateway
restarts — a port of openclaw-meshcore #48's v2 design (four adversarial
review rounds), adapted for Meshtastic. Admitted session-bound frames are
appended to a per-account SQLite event log (`node:sqlite`, no native
dependency) and claimed with a lease before dispatch; attempts count at
claim, so a dead process is a counted attempt and crash loops dead-letter at
`maxDispatchAttempts` (3, logged). Startup maintenance reclaims every
in-flight row owned by another process (owner-tagged leases), dead-letters
stale rows (`maxReplayAgeMs`, default 1 h), then replays the pending backlog
in id order after all listeners are registered (abort-aware, 5-minute cap).
Dispatch marks land via the host `onFinalize` hook; a follow-up accepted
into the host follow-up queue (`deferredToActiveRun`) is marked dispatched —
a host crash before the drain is the documented residual; failures release
the claim for the next start. Persistent dedupe (sender node number +
packet id) collapses firmware retransmits and reconnect replays inside a
**sliding 24 h window on receive time** — no time bucket in the key, so a
retransmit straddling 00:00 UTC stays one frame, while a rebooted sender
whose packet-id counter restarted is only shadowed for 24 h, not a month.
Terminal states blank message bodies at rest (secure-delete + WAL truncate
checkpoint). Pruning runs at startup and hourly, complete rows only, looping
until under the 30-day / 50 000-event budget. The store lives per db path
for the process lifetime and fails open (sticky `degraded` flag) — a store
error never blocks the live path. Default ON — `durability.enabled: false`
to opt out (delete the .sqlite + sidecars for a full wipe). Degrades cleanly
when `node:sqlite` is unavailable (Node < 22.13). Honest limits in the
README: a restart mid-turn can duplicate a reply; a follow-up queued behind
a busy session is only as durable as the host process. Closes #8.

Also: state-dir resolution now uses `os.homedir()` instead of the
`HOME ?? "~"` fallback; README compatibility section corrected to the
current floor (OpenClaw ≥ 2026.10.5 — the manifest has declared it since
v2026.10.28; the docs lagged).

**Upgrading?** This release adds a component that is **on by default** and
stores *pending* inbound message text at rest
(`state/meshtastic-durability-<accountId>.sqlite`) until each turn completes
and the body is blanked. If that is not acceptable on your host, set
`channels.meshtastic.durability.enabled: false` before first start (or after
stopping the gateway) and delete the `.sqlite`, `-wal`, and `-shm` files.
No config migration is needed; the store self-creates on first start.

## 2026.10.28 — 2026-10-20

Inbound envelope migrated to the async Plugin SDK surface
(`resolveInboundSessionEnvelopeContextAsync` /
`createChannelInboundEnvelopeBuilderAsync`). The sync variants retire
2026-12-31 and are removed in the first January 2027 stable. No behavior
change — the #4 golden envelope tests pin byte-identical output. Host
floor raised to `>=2026.10.5` (the async APIs landed in 2026.10.5).
Closes #4.

## 2026.10.27 — 2026-10-20

Fail-closed follow-up to the 2026.10.26 group-reception change: `"allowlist"`
mode now requires a sender gate instead of falling back to admitting everyone.

Fixes

- **`groupPolicy: "allowlist"` is fail-closed.** The legacy `channelAllowlistedWithoutSenderFilter` → effective `"open"` fallback is removed: a listed channel with no `groupAllowFrom` and no per-group `allowFrom` now admits **nobody** instead of every sender in range. Channel and sender are two separate gates and both must pass; `requireMention: true` remains the recommended companion. Tests pin the drop and the explicit-sender dispatch path.

Upgrading?

- If you ran `groupPolicy: "allowlist"` with no sender lists (and relied on the old permissive fallback), channel messages will stop reaching the agent until you add `groupAllowFrom` (or a per-group `allowFrom`). Add your peers' node ids and, ideally, `requireMention: true`.
- DMs and channel transmission are unaffected.

Tooling-tests

- Behavior tests updated: no-sender-list listed channel drops; explicit `groupAllowFrom` dispatches; unlisted sender drops; `requireMention: true` gates unmentioned messages and dispatches mentioned ones.
- Suite: 149 tests across 18 files, all green on openclaw 2026.10.5.

## 2026.10.26 — 2026-10-20

ClawHub audit follow-up (second finding): receive-side defaults and the
documentation now match the guardrails this README promises.

Fixes

- **Group reception default is now `disabled`.** `groupPolicy` defaulted to `"allowlist"`, which gates CHANNELS, not senders — an allowlisted channel with no `groupAllowFrom` and no per-group `allowFrom` silently admitted every sender on that public channel (the plugin's `channelAllowlistedWithoutSenderFilter` → effective `open` fallback, now pinned by tests). New installs, and any config without an explicit `groupPolicy`, receive no channel traffic at all until deliberately opted in. MeshCore parity: both plugins are receive-only for groups by default.
- **Docs corrected to the actual semantics** (README "Safety by default" + quick-setup examples, SECURITY.md, docs/meshtastic.md): `groupPolicy: "allowlist"` admits listed channels — sender narrowing requires `groupAllowFrom` or a per-group `allowFrom`; `requireMention: true` is the recommended companion; and `groupTransmit: false` governs the OUTBOUND direction only — it does not stop inbound channel messages from triggering the agent. All bundled transport examples now show `groupPolicy: "disabled"`; receiving is a separate opt-in example with explicit sender lists and mention gating.

Upgrading?

- **This changes behavior for existing configs that relied on the old default.** If your config does not set `groupPolicy` explicitly, channel messages no longer trigger the agent after this upgrade — that is intentional (the old default was the audit finding). To restore listening deliberately: set `groupPolicy: "allowlist"`, list the channels in `channels` / `groups`, name the senders in `groupAllowFrom` (or per-group `allowFrom`), and set `requireMention: true`.
- If you already had `groupPolicy: "allowlist"` **with no sender lists**, you were admitting every sender on those channels — add `groupAllowFrom` now.
- DMs are unaffected; `dmPolicy: "pairing"` semantics are unchanged.

Tooling-tests

- Schema default test (`groupPolicy` parses as `"disabled"`, explicit `"allowlist"` still accepted), inbound behavior tests: disabled drops channel traffic, allowlist + `groupAllowFrom` drops unlisted senders, `requireMention: true` drops unmentioned messages and dispatches mentioned ones, and the legacy allowlist-without-sender-list path is pinned as the documented trade-off.
- Suite: 148 tests across 18 files, all green on openclaw 2026.10.5.

## 2026.10.25 — 2026-10-20

Security-audit follow-up from the ClawHub review of 2026.10.24: the send
path now refuses reserved broadcast addresses outright, and the plugin is
off the retiring legacy inbound-envelope helper.

Fixes

- **Reserved broadcast addresses refused unconditionally** (ClawHub security audit, 2026-10-20: "do not rely on groupTransmit:false until reserved broadcast addresses are correctly guarded"). The send path now refuses the reserved broadcast node number in every accepted form — `4294967295`, `node:4294967295`, `!ffffffff` (any case, with or without the `meshtastic:` prefix) — plus the `^all` broadcast alias, REGARDLESS of `groupTransmit`. Previously these resolved as ordinary DM targets and would have transmitted to every node in range. Channel targets (`channel:N`, the `broadcast` channel alias) remain the only opt-in broadcast path, still gated by `groupTransmit` with the stricter rate budget. Tests pin every refused form under both flag states, and the docs now state the rule explicitly (README safety section, SECURITY.md, setup screen).

- **Out-of-range node numbers refused at two layers** (same-day hardening on owner review): the send path now accepts only valid node numbers 1-4294967294 — 0, the reserved broadcast number, and every value above 32 bits are refused before any frame exists. This closes a silent wrap: @meshtastic/core writes the destination verbatim into the 32-bit MeshPacket.to field, so !1ffffffff (0x1FFFFFFFF) would have transmitted AS broadcast and node:4294967296 as destination 0. The same range check also runs inside the single device.sendText exit, so no future caller can bypass it. Tests pin !1ffffffff, !0ffffffff (leading-zero broadcast), node:4294967296, node:0, and a direct call to the exit.

Refactors

- **Migrated off deprecated `openclaw/plugin-sdk/inbound-envelope`** (ClawHub retirement notice; mirrors meshcore v2026.10.7, issue #43): replaced the single `resolveInboundRouteEnvelopeBuilderWithRuntime` call with the explicit modern sequence — `resolveAgentRoute` for routing, `resolveInboundSessionEnvelopeContext` for session store path / previous timestamp / envelope options, and `createChannelInboundEnvelopeBuilder` for envelope formatting. The deprecated module is no longer imported anywhere in the plugin. Note: the sync envelope APIs in this sequence carry their own 2026-12-31 retirement window per the publish inspector (meshcore is in the same boat); the final Async envelope surface exists from OpenClaw 2026.10.5, so that migration lands when the host floor reaches it.

Tooling-tests

- **Envelope golden-format tests** (`src/inbound.envelope.test.ts`): direct-DM and group envelope strings are pinned (`[Meshtastic <from> Tue 2023-11-14T22:13:20Z] <body>`) so the SDK migration cannot silently change the agent-visible message format and shift existing sessions/history.
- Suite: 142 tests across 18 files, all green on openclaw 2026.10.5.

## 2026.10.24 — 2026-10-20

OpenClaw 2026.10.5 compatibility: the host removed the plugin-sdk helper
this plugin's gateway lifecycle ran on; this release moves to the public
replacement and adds a guard test that catches the next removed export
before it ships.

Fixes

- **OpenClaw 2026.10.5 load failure.** Compatible with OpenClaw 2026.10.5: replaced the removed `runStoppablePassiveMonitor` with `runPassiveAccountLifecycle` from `openclaw/plugin-sdk/channel-outbound`, passing an explicit `stop` callback that calls the monitor handle's `stop()` — the exact semantics the retired wrapper had (verified against the installed 2026.10.5 runtime: the handle is passed through, the stop closure is awaited, the lifecycle resolves after it). Without this change the plugin fails to register at gateway boot on 2026.10.5.

Compatibility

- **Host floor raised to OpenClaw ≥ 2026.10.1** (`peerDependencies.openclaw`, `openclaw.compat.pluginApi`, `openclaw.install.minHostVersion`): `channel-outbound` and `runPassiveAccountLifecycle` do not exist on 2026.5.26 (verified by packing that release). The build pin (`openclaw.build.openclawVersion`) and devDependency now track 2026.10.5.

Tooling-tests

- **SDK surface guard test** (`src/sdk-surface.test.ts`): scans the plugin's shipped sources at test time, collects every `openclaw/plugin-sdk/*` value import, and asserts each name exists as a real export of the installed host package — a removed export fails the suite before release, not at gateway boot.
- **Gateway lifecycle test** (`src/gateway.lifecycle.test.ts`): start resolves a handle with `stop()`; aborting the signal calls `stop()` exactly once; the lifecycle promise resolves after the stop.
- Suite: 87 tests across 17 files, all green on openclaw 2026.10.5; tests remain state-free by construction (no temp dirs, no host state).

## 2026.10.23 — 2026-10-19

Guided onboarding: the setup wizard now proves the connection before it
writes anything, and reads the node's own identity back as evidence.

Features

- Probe-before-write onboarding wizard. `openclaw onboard` (or re-running channel setup) now walks transport selection (TCP 4403 recommended / HTTP 4433 / USB serial with auto-detected ports), parses `host:port` suffixes, then PROBES the candidate connection before any config is written. Failures get targeted diagnoses instead of a bare error: the classic 4403-vs-4433 mixup is detected from the probe signature and offered as a one-click transport switch; refused connections, VLAN-isolation timeouts, serial ports busy (single-owner rule) or missing (charge-only USB cable), and TLS mismatches each get their specific fix. Retry in place, or save-anyway for later troubleshooting.
- Node identity readback. After a successful probe the wizard reads the node's identity off the radio — node ID, long/short name, LoRa region, firmware version — and warns when the region is UNSET (the node cannot transmit until a region is chosen in the Meshtastic app). Verified end-to-end against live hardware: probe answered in 12 ms, the full identity read in about a second.
- The airtime rule is now a setup screen. Group transmit is presented as an explicit, informed opt-in during onboarding (default stays refused in the send path), and group entries created during setup default to mention-gated (`requireMention: true`) so a listening agent only speaks when addressed.
- Non-interactive setup flags. `openclaw channels add meshtastic` now accepts `--transport tcp|http|serial`, `--serial-path`, `--baud-rate`, `--dm-policy`, and `--group-transmit` alongside the existing `--host` (which now also parses `host:port`) and `--tls`. Ports default per transport (4403 TCP, 4433 HTTP) and are written explicitly.

Tooling-tests

- 85/85 tests (was 69). New suites pin host:port parsing, per-transport port defaults, every probe-diagnosis mapping, baud-rate parsing, and non-interactive input normalization (dmPolicy enum, groupTransmit boolean strings).

Docs

- README quickstart reworked around the three-minute wizard path; the 4403≠4433 gotcha now notes the wizard detects it in-flow.
- New companion skill on ClawHub (`@fintlp/meshtastic-connect`): the verified onboarding path plus the trap guide, for agents asked "make my OpenClaw speak Meshtastic".
- Example host IPs in docs and wizard placeholders are generic (192.168.1.10/.20), not any operator's node.

## 2026.10.22 — 2026-10-18

Airtime protection, a group-transmit guard, and a responsible-disclosure policy.

Features

- Outbound flood guard. The send path now budgets airtime packets per rolling window (defaults: 20 per 10 minutes for DMs, a stricter 3 per 10 minutes for group channels) and refuses a message with a retry hint when the budget is exhausted — before the first frame is transmitted, never partially aired. Tune via channels.meshtastic.sendRateLimit (maxSends / groupMaxSends / windowMs / enabled false to disable).
- Group-transmit code guard (default-deny). The outbound send path now refuses every channel- or broadcast-addressed message unless channels.meshtastic.groupTransmit is set to true explicitly. Previously, group replies would transmit whenever group policy allowed them. DMs are unaffected. Tests pin both the refusal and the opt-in, and the README safety section now documents the guard. If you rely on channel replies, set groupTransmit to true when upgrading.

Docs

- SECURITY.md: responsible-disclosure policy (private reporting via GitHub Security Advisories, scope, response expectations).

## 2026.10.21 — 2026-10-18

Installability pass. Same-day follow-up to v2026.10.20; the changelog
date is the true ship date.

Docs / install metadata

- README Install section now leads with the ClawHub one-liner
  (openclaw plugins install clawhub:@fintlp/openclaw-meshtastic) and the
  channels add quickstart; the git-checkout path is marked development.
- package.json gains keywords (openclaw, meshtastic, lora, mesh, radio,
  off-grid and friends) and a homepage link for registry and search
  surfaces.
- install.defaultChoice flipped from npm to clawhub: the package is not
  published on npm, so an npm-preferred install path would fail. The
  documented install command was already the ClawHub one; now the
  metadata agrees. No code changes in this release.

## 2026.10.20 — 2026-10-18

Catalog icon. Same-day follow-up to v2026.10.19; the changelog date is
the true ship date.

Docs / catalog

- ClawHub catalog icon added: the OpenClaw lobster family style (dark
  navy field, coral creature, teal signal) with a mesh-network triangle
  above the head as the Meshtastic detail. Hand-authored SVG kept in the
  repo at assets/icon.svg (outside the package files list) for future
  edits; the shipped raster is assets/icon.png, 512x512, 25 KB. No code
  changes in this release.

## 2026.10.19 — 2026-10-18

First ClawHub release, published as @fintlp/openclaw-meshtastic. Same-day
follow-up to v2026.10.18; the changelog date is the true ship date.

Fixes

- HTTP transport is now actually selectable: normalizeMeshtasticTransport
  silently rewrote http to tcp, so an HTTP config became a TCP connection
  attempt (ECONNREFUSED on 4433, or protocol garbage against a TCP
  listener). Upstream-lineage bug, present in identical form on
  skrashevich/main; the pre-existing normalizer test pinned TCP, serial
  and unknown values but never the http case. Found by the ported probe
  test going red with a real connection attempt. Regression pin added.

Features

- Bridge-compatibility port, adapted from upstream's unmerged
  cdx/conduct-plugin-audit-for-compatibility branch (original authors
  Sergey Krashevich and copilot-swe-agent): the HTTP probe falls back
  from OPTIONS /api/v1/toradio to GET /api/v1/fromradio?all=false on
  404/405, because serial2tcp-style bridges do not implement OPTIONS;
  reply-id parsing is now strict (digits only, safe positive integer);
  sends report a fallback:<timestamp> message id when a bridge returns
  no ACK and no queue id (every send previously reported messageId 0).
  New probe test file, fallback-id send test. Suite 45/45.

Docs

- README overhaul mirroring the meshcore use-case-forward and
  compatibility-policy pass: use-case tour, the 4403-vs-4433 and
  TCP-ciphertext gotchas up front, an honest group-transmit safety story
  (this plugin can reply on channels when policy allows — no code-level
  receive-only), and a Compatibility and maintenance policy section:
  tracked SDK surface (~31 subpaths), deprecation precedent, stable-
  tracking rule, host floor >= 2026.5.26. Install instructions now point
  at this fork; package description is use-case-led.
- New docs/COMPATIBILITY.md (verified host/plugin/transport matrix) and
  docs/PUBLISHING.md (the ClawHub release run-book, written during this
  debut).

Release mechanics

- Package scoped to @fintlp/openclaw-meshtastic (publish owner), with
  runtimeExtensions/runtimeSetupEntry declared, install npmSpec and
  clawhubSpec mirrored, minHostVersion aligned to >= 2026.5.26, and the
  manifest display name added.

## 2026.10.18 — 2026-10-18

**Fixes**

- **Monitor promise now rejects on a mid-session device disconnect**
  (port of fintlp/openclaw-meshcore#4): the `onDeviceStatus` disconnect
  detector ran cleanup but never rejected the returned lifecycle promise —
  the `settled` check inside the promise executor only runs once at
  construction, so a drop after startup left the promise pending forever
  and the gateway health-monitor blind: channel dark indefinitely, no
  restart. The disconnect path now rejects the lifecycle; abort still
  resolves cleanly. New `monitor.lifecycle.test.ts` pins mid-session
  reject, no-reject-on-connect-event, no resolve-after-reject on late
  abort, and the disconnect-during-startup path.
- **Outbound send result `target` mapped to the structured SDK shape**
  (`{ kind: "conversation", id }`): the openclaw 2026.10.1 SDK types
  `OutboundDeliveryResult.target` as a structured object, not a string —
  `tsc --noEmit` failed on the `sendText` wiring. Same mapping meshcore
  already carries.

## 2026.10.15 — 2026-10-15

**Fixes**

- **Connect + inbound message log lines now reach gateway.log** (#1): the
  "connected to Meshtastic (tcp)" line and both inbound message lines were
  wired to the plugin child logger, which never reaches gateway.log at the
  default level — the connect-line count across months of gateway logs was
  zero. All three sites now route via `console.log`; inbound-text
  redaction is untouched.
- **Dual-zod-instance contamination in the test baseline**: the plugin's
  top-level zod 4.4.3 misread the openclaw SDK's nested zod 4.6.5 schema
  internals, failing all 6 config-schema tests ("expected nonoptional").
  Aligned to the house standard (openclaw 2026.10.1 + zod 4.6.5) → single
  instance. Check `npm ls zod` after any openclaw devDep bump.

**Tooling / tests**

- openclaw devDependency 2026.9.8 → 2026.10.1; zod 4.4.3 → 4.6.5.
- Regression pins for all three log-route sites: the test harness captures
  every event subscriber and fires synthetic packets through both inbound
  paths (plain + encrypted with mocked crypto), with per-site red checks
  plus a no-dual-log assertion. Suite 38/38.

**Repo hygiene**

- This CHANGELOG; issues enabled on the fork; `repository.url` now points
  at the fork.

## 2026.10.11 — 2026-10-11

**Fixes**

- **Migrated off openclaw 2026.10.1 removed compat aliases**: imports of
  `channel-lifecycle` / `channel-message` / `outbound-runtime` moved to
  `channel-outbound`; without this the plugin fails to load on openclaw
  ≥ 2026.10.1. openclaw devDependency 2026.5.26 → 2026.9.8 (2026.5.26
  predates `channel-outbound`).

## 2026.6.14 — 2026-06-14

(Carried in the 2026.10.11 release; version was not bumped at the time.)

- **Migrated to the OpenClaw 2026.6.5+ adapter pattern**:
  `runChannelInboundEvent()` adapter-based inbound API replaces the
  deprecated `core.channel.turn.runAssembled()`.

## 2026.5.30 — 2026-05-29

(Upstream lineage, kept for continuity.)

- Inbound message text redacted from gateway logs by default.
- Monitor rejects pending commands on disconnect; disconnect timeout.
- TCP decrypt startup race fixed.

## Initial feature set — 2026-05 (upstream lineage)

- Meshtastic protobuf transports: HTTP, TCP, serial; TCP as default.
- AES-CTR decryption for TCP/serial transport.
- Package renamed `openclaw-meshtastic`; docs use anonymised node-id/IP
  placeholders.
