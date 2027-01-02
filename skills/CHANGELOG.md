# Skills changelog

Skills in this folder are published to ClawHub separately from the plugin, with their own semantic versions. They are not part of the plugin package. The publish flow is in docs/PUBLISHING.md, section "Publishing the skills". Keep each section plain: its text is the `--changelog` for the ClawHub release.

## Unreleased

- Security: channel summaries are written by a model call without tools (plugin versions after 2026.12.16) and go to a chat only. The email option is gone, because one run would read strangers' messages and could send mail.

## meshtastic-connect 1.7.2 - 2027-01-02

- New suggestion: a touch display on the wall with the separate project Mesh Monitor Station, connected by the skill mesh-station-connect.
- New topic: radio.

## meshtastic-connect 1.7.1 - 2027-01-01

- Clearer about going off-grid: messages travel by radio with no internet needed on the way, and with a local AI model the whole loop runs off-grid.
- The backup use for an internet outage now names the local AI model that it needs.

## meshtastic-connect 1.7.0 - 2026-12-31

- New: radio warnings (plugin 2026.12.16 and newer). The skill explains the optional messages about noise, reception, quiet nodes and low batteries, that they are off by default, and what to do before going back to an older plugin version.
- New example asks: "Warn me when reception gets worse" and "Tell me when my hilltop node goes quiet".
- HTTP transport: corrected. From plugin 2026.12.16 direct messages over HTTP get the same key check as over TCP. Receiving is tested on a real node, sending is not. TCP stays the recommendation.
- Firmware 2.8: a node that is upgraded gets a new id. The skill now points to the guide.

## meshtastic-connect 1.6.0 - 2026-12-23

- New: station history (plugin 2026.12.14 and newer). The skill explains the optional record that shows how the mesh changes over days and weeks, how to switch it on after asking the user, what it stores (numbers only) and what to do before going back to an older plugin version.
- New example asks for trends: "Do we hear more stations than last month?" and "Since when is the noise worse?"
- Compatibility: use plugin 2026.12.14 or newer for openclaw message send. The command needs a running gateway.

## meshtastic-connect 1.5.0 - 2026-12-20

- Rewritten opening: the skill now shows what the plugin can do once it runs, not only how to connect. New example asks (daily summary, keyword alerts, stations heard, batteries, channel load, map and report) and a "What the user gets" overview: chat by radio, summaries, alerts, station stats, dashboard and report with charts, offline map, access tiers, and the safe defaults.
- New description: "Put your OpenClaw agent on Meshtastic. Chat by radio, daily mesh summaries, keyword alerts, station stats, maps."
- "Suggest a use" lists the briefing, alerts, mesh questions and dashboard, report and map next to the existing uses.
- Node map: send a screenshot (PNG) or PDF of the map. OpenClaw does not send .html files as chat attachments.
- Says that the bundled meshtastic-operate skill answers these questions once the plugin is installed.

## meshtastic-connect 1.4.0 - 2026-12-20

- Node map: with plugin 2026.12.10 or newer, points to the offline station map in the bundled operate skill and the docs/DASHBOARDS.md guide.
- Access tiers: before a use that lets other people in, points to the operate skill's recipe for a guest agent without tools (plugin 2026.12.10 and newer).
- Says that hidden characters are removed from mesh text from plugin 2026.12.10, and that the agent's tool policy is still needed.
- Version notes that said "after 2026.12.3" now name 2026.12.4. Publish together with plugin 2026.12.10.

## meshtastic-connect 1.3.0 - 2026-12-18

- Day-2 help: from plugin 2026.12.9 the bundled meshtastic-operate skill loads on its own when the owner asks about the Meshtastic channel (use cases, station dashboard, status), still owner-only for changes and never for mesh-originated requests. Names the agent tool policy (docs/AGENT-SCOPING.md) as the real guard for mesh sessions. Publish together with plugin 2026.12.9.

## meshtastic-connect 1.2.0 - 2026-12-16

- New section "Channel monitor and station stats" for plugin 2026.12.8 and newer: summaries and keyword alerts to the owner's own chat, /meshtastic_log_clear, read-only station statistics, and where the bundled operate skill takes over. Publish together with plugin 2026.12.8.

## meshtastic-connect 1.1.2 - 2026-12-13

- Task-first description: "Send and receive Meshtastic LoRa messages from your OpenClaw agent".
- Warns against the unscoped ClawHub listing openclaw-meshtastic, the dormant upstream build without the send limits, the identity gate or inbound durability.
- HTTP port corrected: the node's web server runs on port 80 (443 with TLS), which plugin 2026.12.4 and newer use by default. The old text said 4433 and that HTTP must be enabled on the node.
- New: setup of commands.ownerAllowFrom for the weak-encryption DM hold (/meshtastic_approve, plugin 2026.12.4 and newer), with the warning that config set replaces the list.
- Flood guards rewritten for the airtime budget in plugin 2026.12.4 and newer: 9% of a rolling hour on air, a DM packet limit derived from it (26 per 10 minutes on LongFast), and agent turns that follow the same limits. Loosening any of it is called a security change.
- Access defaults mention the channel digest log (groupMonitorMode: "digest") for admitted channel messages.
- Trap corrected: the node decrypts every transport's packets, not the plugin. The old text said the plugin decrypts client-side.
- New "Changing settings later" section: explain, show the current value, back up, confirm risky changes, apply one change, verify, undo. Points at /meshtastic-operate for the full settings table.

## meshtastic-connect 1.1.1 - 2026-12-07

- New compatibility note: use plugin 2026.12.3 or newer before running `openclaw channels status --probe` on a live gateway; older versions can knock the running channel off the node.
- Points owners at the bundled `/meshtastic-operate` command (`/meshtastic_operate` on Telegram) for day-2 help.
- Published with `--name "Meshtastic Connect"`, but ClawHub kept the stored display name on this update, so the listing still shows the slug. The ClawHub changelog for 1.1.1 claims the name was set; that bullet is wrong and cannot be edited there.

## meshtastic-connect 1.1.0 - 2026-12-07

- Minimum OpenClaw corrected to 2026.10.5 (the live 1.0.4 still said 2026.10.1).
- New: OpenClaw 2026.12.x needs plugin 2026.12.1 or newer, and an "Already installed? Update" section (stop the gateway, update, start, probe).
- New: "Which mesh?" pointer to meshcore-connect, a short "What the user gets" section, and a "Suggest a use" section with seven recipes, matching meshcore-connect.
- Access defaults now include `groupPolicy: "disabled"`, the allowlist two-step (channels and senders), pairing approval commands and both flood guard layers with their numbers.
- Transport status stated honestly: TCP verified in production, HTTP and serial implemented and test-covered.
- Troubleshooting points at `openclaw channels logs --channel meshtastic` and the `identity gate drop` line.
- Shorter description (under 160 characters) and a homepage link.
- Every reference to a repo file is now a full GitHub link. ClawHub's skill card for 1.0.4 marked the review as partial because of unresolved references.

## meshtastic-connect 1.0.4 - 2026-11-16

Security-audit fix (Medium, Output Handling): node-map workflow prefers a local file; the geojson.io shortcut needs an explicit owner request and carries the full warning.

## Earlier

1.0.0 to 1.0.3 (2026-10-18 to 2026-11-16): first release as the ClawHub onboarding skill, OpenClaw 2026.10.5 compatibility note, firmware 2.7.15 and identity-gate guidance.
