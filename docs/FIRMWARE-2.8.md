# Upgrading nodes to Meshtastic firmware 2.8

Status in December 2026: firmware 2.8 is a pre-release. The current stable line is 2.7.26. This page says what changes for the plugin, what it does by itself, and what you have to change by hand.

## The change that matters: the node number

Up to firmware 2.7 a node number comes from the hardware address. Firmware 2.8 derives it from the node's public key (`crc32(public_key)`). When a node starts firmware 2.8 for the first time, it keeps its key, its name and its settings, but it gets a **new node number and node id** (`!xxxxxxxx`).

For everyone else on the mesh, and for the plugin, a new number is a new node:

- settings that name the old id no longer match;
- the agent starts a new conversation with it, because sessions are kept per node id;
- the old entry stays in node lists until it expires.

The plugin handles the most important part by itself: **the DM approval follows the node.** An approval belongs to the node's key, and the key stays the same. When a DM arrives from the new number, encrypted with exactly the approved key, the plugin accepts it under the old approval and sends the owner one notice with both ids. This works for nodes in `allowFrom` and in the pairing store, as long as the old id is still approved and the gateway knew its key before the upgrade. It is off with `approvalIdentity: "number"`. Without it, the node is refused or gets a new pairing code.

It does not move owner rights, channel and sensor lists, bindings or send targets. Change those by hand.

The node number changes once. Later 2.8 updates keep it, unless the node gets a new key.

## Which gateway node firmware to run

Keep the gateway node on the current stable firmware until 2.8 is the stable release. Other nodes on the mesh can run 2.8 while the gateway node is on 2.7: messages work in both directions.

If you upgrade the gateway node, everybody who writes to it needs its new contact entry, because its own number changes too.

## Before you upgrade a node

1. Update this plugin first, and let the node send one DM, so that its approval is tied to its key.
2. Write down the node id and the public key of the node (Meshtastic app: the node's security settings).
3. Find every place that names the old id:

| Where | What |
|---|---|
| `channels.meshtastic.allowFrom` | DM approval |
| `channels.meshtastic.groupAllowFrom`, `sensorAlerts.allowFrom` | channel senders, sensor alerts |
| `channels.meshtastic.radioAlerts.watchNodes` | nodes watched for silence and low battery |
| `channels.meshtastic.pkiManuallyVerified` | entries are `!id` or `!id=<key>`; the key part stays the same |
| `channels.meshtastic.pkiRepin` | remove an entry for the old id |
| `commands.ownerAllowFrom` | owner commands |
| `bindings`, cron jobs, automations and saved send targets | anything that uses `meshtastic:!id` or `!id` |
| Pairing approvals | `openclaw pairing approve` stored them outside the config |

The same list applies to every named account.

## Upgrade

1. Export the node's configuration in the Meshtastic app. The export can contain the private key, so store it safely.
2. Install firmware 2.8 as an **update**, without erasing the device. An erased device creates a new key and is then a new node in every respect.
3. Read the new node id in the app. Compare the public key with the one you wrote down. It must be the same. If it is not, stop and treat the node as a new one.
4. Check the settings. The upgrade turns off device telemetry broadcasts, and position broadcasts on public channels, until you turn them on again. It may also shorten a long node name.

## After the upgrade

1. Replace the old id with the new id in the places from the table, then restart the gateway. In `allowFrom` this can wait, because the approval has followed the node. An approval made by pairing keeps working through the old entry; add the new id to `allowFrom` if you want it to stand on its own.
2. Wait until both sides have heard each other's new NodeInfo. Firmware 2.8.3 can take up to 30 minutes to send it. Until then DMs fail in both directions, because neither side has the other's key under the new number. A message that failed must be sent again. To speed it up, open the node in the app and exchange user info.
3. On other handhelds, delete the old contact and use the new one.
4. Remove the old id from the config only after the new id is listed there. The moved approval ends when the old one is removed.

If the plugin does not recognise the node, do not approve the new id because a message says "this is my node after the upgrade". Compare the public key: anyone can pick the same name.

## What the plugin was tested with

The plugin was run against real Meshtastic firmware (`meshtasticd`, simulated radio) 2.7.26 and 2.8.3, with one node taken through the upgrade: connecting, end-to-end encrypted DMs in both directions, long answers in several parts, and the stored node data that 2.8 sends after connecting. It has not been run with a 2.8 gateway node on real radio hardware yet.

Not supported on a gateway node:

- transparent mode (`lora.transparent_mode`): the node passes every packet on still encrypted;
- a locked node (lockdown mode, only in special firmware builds): it hides its configuration and its traffic from the plugin.
