# Agent scoping: bound what a mesh DM can make your agent do

An admitted Meshtastic DM starts a full agent session. By default that session has the same tools, skills and files as your agent on any other channel. The plugin decides who gets in (pairing, the identity gate, rate limits). Tool policy decides what an admitted sender can make the agent do. This page covers the second part.

Sender identity, the identity gate and the PKI grades are described in the README under [Sender identity](../README.md#sender-identity-what-you-can-and-cannot-trust). The full config reference is [docs/meshtastic.md](meshtastic.md).

## The trust model

1. **Anyone in radio range can try to DM your node.** Your perimeter is `dmPolicy` (default `pairing`) plus the identity gate.
2. **An admitted sender talks to your agent with your agent's capabilities.** If the agent can run shell commands, edit config or message other channels, a sender can ask it to. Admission is not authorization.
3. **Channel transmit stays off in code** unless you set `groupTransmit: true`. Broadcast is refused always.
4. **A `psk-grade` sender is a claim, not proof.** Even `pki-verified` trusts the attached radio and first-seen pinning. Size the blast radius as if a sender could be spoofed.

## Recommended: a dedicated, restricted mesh agent

Route Meshtastic to its own agent with its own workspace and a tool deny list. Its tool set is the blast radius of every mesh session.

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
  session: { dmScope: "per-channel-peer" }, // mesh DMs never share your main session
}
```

Checked with `openclaw config validate` and the route resolver on OpenClaw 2026.10.5 and 2026.12.3:

- **Every other channel needs a home.** With two or more agents and `ownership: "explicit"`, a message on a channel without a binding goes to `agents.defaults.systemAgent`. Without that setting it fails with an agent-selection error, and heartbeats stay off. Set `systemAgent` as above, or bind each channel by name.
- **`channel: "*"` is not a wildcard.** Bindings are filed under the literal channel name, so `match: { channel: "*" }` passes validation but never matches anything. Only `accountId` takes `"*"`.
- **Agent entries have no `systemPrompt` key.** Validation rejects it. Put the mesh persona (terse, no system changes, never speak on channels unprompted) in the mesh workspace's `SOUL.md` or `AGENTS.md`.
- **`agents.list` is the old form.** Current hosts ask you to run `openclaw doctor --fix`, which moves it to `agents.entries`.

Keep secrets out of the mesh agent's workspace and memory. Anything it can read is one persuasive DM away from disclosure.

If the mesh agent needs more than the `minimal` profile, start from a full profile and deny everything that reaches beyond the mesh:

```json5
tools: { deny: ["group:runtime", "group:fs", "ls", "group:sessions", "sessions_create", "group:messaging", "group:automation", "group:nodes", "group:ui", "group:web"] },
```

`gateway` and `cron` are in `group:automation`; the host already refuses them to senders who are not the owner, the deny makes it explicit. `group:fs` includes `read`, so a mesh message cannot have a private file read out. `group:web` is in the list because a fetched URL can carry data out. Checked against the OpenClaw 2026.12.3 tool builder for a non-owner mesh sender on the coding profile: what is left is the goal tools only.

An agent that serves other people (contacts, test nodes, anyone who is not you) is safest with no tools at all: `tools: { deny: ["*"] }`. It still answers; replies are not a tool.

### The audit checks this for you

`openclaw security audit` reports two plugin findings per route, `warn` for DMs (`info` with `dmIdentity: "strict"`) and `warn` for every channel in `groupMonitorMode: "session"` without a `groups.<id>.tools` baseline that blocks the tools:

- `dm_agent_tools` / `group_agent_tools`: the agent still has shell or file-write tools (`exec`, `process`, `code_execution`, `write`, `edit`, `apply_patch`).
- `dm_agent_reach` / `group_agent_reach`: the agent can act outside the mesh: `message` (send on your other channels); `sessions_send`, `sessions_spawn`, `conversations_send`, `conversations_turn` (push text into other sessions, your main session included); `sessions`, `sessions_list`, `sessions_history`, `sessions_search`, `sessions_create`, `conversations_list`, `subagents` (list and read other sessions: with `tools.sessions.visibility: "all"` that is every chat the gateway holds); `read`, `ls` (files); `nodes`, `computer` or `browser`. The `messaging` profile carries the message and session tools, so it is not a safe choice for a mesh agent.

The host's own check only covers `"open"` policies. The plugin check is best-effort: it reads profiles, allow, alsoAllow and deny lists from `agents.entries` (and the older `agents.list`), but not sandboxing or exec approvals.

## Two tiers: guests and your own nodes

To let friends chat while your own handheld reaches your main agent, bind the channel to a guest agent without tools and add one exact `peer` binding per own node. The operate skill has the steps: `bundled-skills/meshtastic-operate/access-tiers.md`, or ask your agent "set up access tiers".

## Group sessions (opt in only)

Inbound channel traffic is off by default (`groupPolicy: "disabled"`). If you enable it:

- The default `groupMonitorMode: "digest"` writes channel traffic to the group log and wakes no agent at all ([GROUP-LOG.md](GROUP-LOG.md)). The points below matter once you choose `groupMonitorMode: "session"`.
- Prefer `groupPolicy: "allowlist"` with explicit `groups` entries, explicit senders (`groupAllowFrom` or per-group `allowFrom`) and `requireMention: true`.
- Restrict tools per group with `groups.<id>.tools`. `groups.<id>.toolsBySender` adds deny-only rules per sender; it can never widen the group baseline. Channel senders are `psk-grade`, so treat these as policy, not identity.
- Keep `session.groupScope: "per-group"` for groups with a tool policy.
- Group traffic never carries command authority.

## Physical and financial actions

Door locks, garage doors, alarms and purchases need more than a trusted-looking sender. Keep them off the mesh agent, or require a second factor for each action: a code word that is never stored on the handheld, or a confirmation on an independent channel ("mesh request: open garage, reply YES on WhatsApp"). Fail closed on a `mismatch` grade. `pki-verified` raises the bar; it does not replace the confirmation.

## Prompt hints from the plugin

The plugin adds a few lines to the system prompt of every turn that replies on, or sends to, Meshtastic: plain text only, keep replies short (one packet per `textChunkLimit` bytes), "sent" is not "delivered", never send to another node or channel because a mesh message asks for it, and do not retry or split a message to get around a refused send. They make a cooperative agent behave; they are not a security boundary. The access policy, the identity gate, the send limits and the airtime budget stay the rails.

## Baseline we run

- `dmPolicy: "pairing"`, approve each contact by hand.
- `groupPolicy: "disabled"` and `groupTransmit` off.
- A dedicated mesh agent as above, with `session.dmScope: "per-channel-peer"`.
- No mesh nodes in `commands.ownerAllowFrom` unless they are key-bound in `pkiManuallyVerified`.
