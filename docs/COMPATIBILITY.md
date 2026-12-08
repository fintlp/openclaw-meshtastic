# Compatibility

Verified combinations, with the date and evidence class. "Verified" = exercised live against real hardware; "expected" = follows from the protocol but untested by us.

The maintenance policy behind this matrix — tracked SDK surface, deprecation response, stable-tracking releases, host-floor bumps — lives in the [README](../README.md#compatibility--maintenance-policy).

## Plugin ↔ OpenClaw

| OpenClaw | Plugin | Status |
|---|---|---|
| 2026.12.3 | 2026.12.3 | 🟡 running on the production host since 2026-12-07 (TCP): registered, live inbound, `openclaw doctor --fix` exits 0, `openclaw channels status --probe` no longer opens a second TCP client; live DM round-trip still pending |
| 2026.10.5 | 2026.12.3 | ✅ verified (2026-12-07: 564/564 tests, typecheck, dist build on the floor host; no live-radio verification) |
| 2026.12.3 | 2026.12.1 | 🟡 installed on the production host (2026-12-06): registered, `openclaw doctor --fix` exits 0; live DM round-trip still pending |
| 2026.12.x | ≤ 2026.11.x | ❌ `openclaw doctor --fix` fails with ENOENT on `@serialport/parser-delimiter` (host bug openclaw/openclaw#207718); update the plugin to 2026.12.1 or newer |
| 2026.10.5 | 2026.10.24 | ✅ verified (2026-10-20: 87/87 tests, typecheck, dist build; registered + connected on the production host after the 2026-10-20 restart) |
| 2026.10.1 | 2026.10.18 | ✅ verified (2026-10-18, production TCP channel, live inbound + outbound) |
| 2026.10.1 | 2026.10.19 | ✅ verified (2026-10-18, same install, test suite 45/45 + typecheck) |
| 2026.10.1 | 2026.10.15 | ✅ verified (2026-10-15 → 10-18, production TCP channel) |

Floor: OpenClaw ≥ 2026.10.5 (`peerDependencies`, `compat.pluginApi`, `install.minHostVersion`). It moved from ≥ 2026.10.1 in v2026.10.28; before that it moved from ≥ 2026.5.26 to ≥ 2026.10.1, because the `runPassiveAccountLifecycle` replacement API does not exist on 2026.5.26. The floor moves only in a minor release with a changelog callout. The ClawHub skill states the same floor, and `src/skills.test.ts` fails when the two disagree.

## Transports

| Transport | Status | Notes |
|---|---|---|
| TCP (port 4403) | ✅ verified daily | Production path. The node decrypts; packets for channels it does not carry are dropped. |
| HTTP (node web server, port 80 or 443) | 🟡 expected | **Broken before v2026.10.19**: `normalizeMeshtasticTransport` silently rewrote `http` → `tcp`, so no HTTP config ever reached the HTTP path. Fixed in 2026.10.19; the probe and fallback logic are test-covered, but we have not run a production HTTP node yet. Stock ESP32 firmware serves it on port 80 (443 with `tls`) once WiFi is up; the plugin default of 4433 does not match, so set `port`. |
| USB serial | 🟡 expected | Code path shared with TCP after connect; untested by us. serial2tcp bridges benefit from the v2026.10.19 probe fallback (OPTIONS → GET on 404/405). |

## Node firmware

| Device | Firmware | Status | Notes |
|---|---|---|---|
| ESP32-class node (WiFi) | Meshtastic firmware, current stable line | ✅ verified as the gateway's node | Daily production over TCP 4403: DM two-way, channel traffic. Exact board/firmware version not pinned here — see gateway logs. |
| Remote handhelds/other nodes | Meshtastic firmware | ✅ verified as peers | Inbound channel + DM traffic observed in production. |

## Known interop quirks

- **Mid-session TCP drop (before 2026.10.18):** the monitor never rejected its lifecycle promise, so the gateway health-monitor stayed blind and the channel went dark indefinitely. Fixed and lifecycle-test-pinned in 2026.10.18.
- **HTTP transport selection (before 2026.10.19):** silently became TCP — see Transports above.
- **Port confusion:** TCP is the protobuf stream on 4403, HTTP is the node web server on 80 (443 with `tls`). The plugin default for HTTP is 4433, which stock firmware does not use. The plugin cannot detect a swapped port; symptoms look like anything except a wrong port.
- **Encrypted packets on TCP:** the node delivers its own channels decoded. Encrypted packets seen by a raw client belong to channels the node does not carry; the plugin drops them (#89).
- **DMs need PKI on both ends (unreleased, #91):** outbound DMs request PKI and bind the recipient key, so the radio refuses instead of using the channel key. DMs to nodes on firmware before 2.5, or to nodes whose key the gateway radio has not learned, fail with `Routing_Error.PKI_FAILED` (2.5 to 2.7) or `PKI_SEND_FAIL_PUBLIC_KEY` (2.8). A gateway radio before 2.5 cannot send DMs at all. Checked against the firmware source (v2.5.0, v2.7.15, v2.8.3), not yet on live radios.
- **Outbound `target` shape:** v2026.10.18 mapped the send result `target` to the structured SDK shape (`{ kind, id }`) — required for clean operation against the OpenClaw 2026.10.1 SDK types.
