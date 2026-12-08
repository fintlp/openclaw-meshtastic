# Skills changelog

Skills in this folder are published to ClawHub separately from the plugin, with their own semantic versions. They are not part of the plugin package. The publish flow is in docs/PUBLISHING.md, section "Publishing the skills". Keep each section plain: its text is the `--changelog` for the ClawHub release.

## meshtastic-connect Unreleased

- New: setup of `commands.ownerAllowFrom` for the weak-encryption DM hold (`/meshtastic_approve`), with the warning that `config set` replaces the list. Ships with the next skill release; the hold itself is in the plugin.
## meshtastic-connect 1.1.2 - unreleased

- Task-first description: "Send and receive Meshtastic LoRa messages from your OpenClaw agent".
- Warns against the unscoped ClawHub listing `openclaw-meshtastic`, the dormant upstream build without the send limits, the identity gate or inbound durability.
- HTTP port corrected: the node's web server runs on port 80 (443 with TLS), so set `port` when choosing HTTP. The old text said 4433 and that HTTP must be enabled on the node.
- Publish with the display name "Meshtastic Connect" set in the ClawHub web upload dialog, because the CLI ignores `--name` on updates.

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
