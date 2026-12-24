# Compatibility

Verified combinations, with the date and evidence class. "Verified" = exercised live against real hardware; "expected" = follows from the protocol but untested by us.

The maintenance policy behind this matrix (tracked SDK surface, deprecation response, stable-tracking releases, host-floor bumps) lives in the [README](../README.md#compatibility--maintenance-policy).

## Plugin ↔ OpenClaw

| OpenClaw | Plugin | Status |
|---|---|---|
| 2026.12.16 | 2026.12.10 | ✅ verified (2026-12-20: 1077/1077 tests, typecheck, dist build; a real gateway with simulated nodes: update from 2026.12.9, DM round trip, restart without a replay, group log, report, map, security audit; no live-radio verification) |
| 2026.10.5 | 2026.12.10 | ✅ verified (2026-12-20: 1077/1077 tests, dist build; the same gateway test with a fresh install; no live-radio verification) |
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
| HTTP (port 80, node web server API) | 🟡 expected | **Broken before v2026.10.19**: `normalizeMeshtasticTransport` silently rewrote `http` → `tcp`, so no HTTP config ever reached the HTTP path. Fixed in 2026.10.19; the probe and fallback logic are test-covered, but we have not run a production HTTP node yet. **Up to 2026.12.14 the channel still ended right after the connect**, and messages waiting together in the node were lost or mixed; both are fixed in 2026.12.15. Tested on a real node (firmware 2.7.26): the link stayed up, and five DMs sent shortly after each other arrived once each and in order. **Up to 2026.12.15 DMs did not reach the agent with the default settings**, because the plugin did not read the PKI proof over HTTP. That is fixed in the next release and tested on the same node: PKI DMs from a node with a known key arrived as `pki-verified`. Sending over HTTP is not tested on a real node. The default port was 4433 up to 2026.12.3, which the firmware does not listen on by default; it is now 80 (443 with tls). |
| USB serial | 🟡 expected | Code path shared with TCP after connect; untested by us. serial2tcp bridges benefit from the v2026.10.19 probe fallback (OPTIONS → GET on 404/405). |

## Node firmware

| Device | Firmware | Status | Notes |
|---|---|---|---|
| ESP32-class node (WiFi) | Meshtastic firmware, current stable line | ✅ verified as the gateway's node | Daily production over TCP 4403: DM two-way, channel traffic. Exact board/firmware version not pinned here: see gateway logs. |
| Remote handhelds/other nodes | Meshtastic firmware | ✅ verified as peers | Inbound channel + DM traffic observed in production. |
| Gateway node on firmware 2.8 | 2.8.3 (pre-release) | 🟡 tested with a simulated radio | Connect, encrypted DMs in both directions, long answers and the stored node data after connect were run against the real 2.8.3 firmware (`meshtasticd`), not yet on radio hardware. Upgrading a node changes its number: see [FIRMWARE-2.8.md](FIRMWARE-2.8.md). Packet signatures (`xeddsa_signed`, MeshPacket field 22) and AES-CCM channels (`use_aead`, ChannelSettings field 8) are read from unknown protobuf fields (#90). These two were tested with hand-built packets only. |

## Known interop quirks

- **Mid-session TCP drop (before 2026.10.18):** the monitor never rejected its lifecycle promise, so the gateway health-monitor stayed blind and the channel went dark indefinitely. Fixed and lifecycle-test-pinned in 2026.10.18.
- **HTTP transport selection (before 2026.10.19):** silently became TCP, see Transports above.
- **Port confusion 4403 vs 80:** TCP is the protobuf stream on 4403, HTTP is the node web server API on 80 (443 for HTTPS). The plugin cannot detect a swapped port; symptoms look like anything except a wrong port.
- **Encrypted packets on TCP:** the node delivers its own channels decoded. Encrypted packets seen by a raw client belong to channels the node does not carry; the plugin drops them (#89).
- **DMs need PKI on both ends (2026.12.4, #91):** outbound DMs request PKI and bind the recipient key, so the radio refuses instead of using the channel key. DMs to nodes on firmware before 2.5, or to nodes whose key the gateway radio has not learned, fail with `Routing_Error.PKI_FAILED` (2.5 to 2.7.18) or `PKI_SEND_FAIL_PUBLIC_KEY` (2.7.19 and newer). A gateway radio before 2.5 cannot send DMs at all, and since 2026.12.5 neither can a radio that has not reported its firmware version (a DM waits up to 15 seconds for it). Checked against the firmware source (v2.5.0, v2.7.15, v2.8.3). Minimum versions and the reasons: README, "Versions to run, and why".
- **One text every 2 seconds:** firmware 2.7.4 and newer refuses a text from its client within 2 seconds of the last one (`Routing_Error.RATE_LIMIT_EXCEEDED`), whoever the recipients are. The plugin keeps 2.3 seconds between texts and retries a refused one once.
- **Outbound `target` shape:** v2026.10.18 mapped the send result `target` to the structured SDK shape (`{ kind, id }`), required for clean operation against the OpenClaw 2026.10.1 SDK types.
