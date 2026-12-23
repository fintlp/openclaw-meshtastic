import {
  getWeakDmReleaser,
  listHeldWeakDms,
  normalizeWeakDmCode,
  takeHeldWeakDm,
} from "./weak-dm-hold.js";

/**
 * Owner commands for held weak-encryption DMs:
 *   /meshtastic_approve <code>   release that one message to the agent
 *   /meshtastic_deny <code>      discard it
 * Either command without a code lists what is held.
 *
 * Only an owner may use them, and never from a mesh channel: a mesh sender
 * must not be able to approve its own message.
 */

type CommandContext = {
  senderId?: string;
  from?: string;
  channel: string;
  channelId?: string;
  isAuthorizedSender: boolean;
  senderIsOwner?: boolean;
  /** Operator scopes of a Gateway client (Control UI, terminal UI, CLI); absent for chat channels. */
  gatewayClientScopes?: string[];
  args?: string;
  config: unknown;
};

type CommandResult = { text: string };

type CommandApi = {
  registerCommand?: (command: {
    name: string;
    description: string;
    acceptsArgs?: boolean;
    requireAuth?: boolean;
    requiredScopes?: Array<typeof OWNER_COMMAND_SCOPE>;
    handler: (ctx: CommandContext) => CommandResult | Promise<CommandResult>;
  }) => void;
};

const MESH_CHANNELS = new Set(["meshtastic", "meshcore"]);

/**
 * Owner commands are registered with this operator scope. The host then
 * enforces it itself: a Gateway client (Control UI, terminal UI, CLI) needs
 * the admin scope, and a chat sender must be a configured command owner
 * (commands.ownerAllowFrom). It also makes the host pass senderIsOwner to
 * the handler; without a required scope a community plugin never sees it,
 * which is why the Control UI and terminal UI were refused before.
 */
export const OWNER_COMMAND_SCOPE = "operator.admin" as const;

function norm(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "");
}

/** True when the command sender is an owner on a non-mesh channel. */
export function isWeakDmApprover(ctx: CommandContext): boolean {
  const channel = norm(ctx.channelId ?? ctx.channel ?? "");
  if (!channel || MESH_CHANNELS.has(channel) || MESH_CHANNELS.has(norm(ctx.channel ?? ""))) {
    return false;
  }
  if (!ctx.isAuthorizedSender) {
    return false;
  }
  if (ctx.senderIsOwner === true) {
    return true;
  }
  // A Gateway client with the admin scope is the operator (Control UI,
  // terminal UI, CLI). Chat senders have no client scopes.
  if (Array.isArray(ctx.gatewayClientScopes) && ctx.gatewayClientScopes.includes(OWNER_COMMAND_SCOPE)) {
    return true;
  }
  const commands = (ctx.config as { commands?: { ownerAllowFrom?: unknown } } | undefined)?.commands;
  const entries = Array.isArray(commands?.ownerAllowFrom) ? commands.ownerAllowFrom : [];
  const ids = [ctx.senderId, ctx.from].filter((v): v is string => typeof v === "string" && v.trim() !== "");
  const candidates = new Set<string>();
  for (const id of ids) {
    const n = norm(id);
    candidates.add(n.startsWith(`${channel}:`) ? n : `${channel}:${n}`);
  }
  for (const entry of entries) {
    if (typeof entry !== "string" && typeof entry !== "number") {
      continue;
    }
    const n = norm(String(entry));
    // A wildcard never makes anyone an approver.
    if (n.includes("*")) {
      continue;
    }
    if (candidates.has(n)) {
      return true;
    }
  }
  return false;
}

/**
 * The refusal tells an authorized sender on a non-mesh channel which id to
 * add to commands.ownerAllowFrom, so the owner can finish the setup. A mesh
 * sender gets no hint.
 */
export function weakDmRefusal(ctx: CommandContext): string {
  const base = "Only the owner can do this, from a non-mesh channel listed in commands.ownerAllowFrom.";
  const channel = norm(ctx.channelId ?? ctx.channel ?? "");
  const id = typeof ctx.senderId === "string" ? norm(ctx.senderId) : "";
  if (!ctx.isAuthorizedSender || !channel || MESH_CHANNELS.has(channel) || MESH_CHANNELS.has(norm(ctx.channel ?? "")) || !id) {
    return base;
  }
  const entry = id.startsWith(`${channel}:`) ? id : `${channel}:${id}`;
  return `${base} If you are the owner, add "${entry}" to commands.ownerAllowFrom (see the plugin README, "Owner id for held DMs").`;
}

function listText(): string {
  const items = listHeldWeakDms();
  if (items.length === 0) {
    return "No Meshtastic DMs are held.";
  }
  const lines = items.map(
    (item) =>
      `${item.code}: from ${item.senderId} (account ${item.accountId}, ${item.unconfirmedKeySha256 ? `key fp=${item.unconfirmedKeySha256.slice(0, 12)} not confirmed` : `grade ${item.grade}`}), expires ${new Date(item.expiresAt).toISOString().slice(0, 16).replace("T", " ")} UTC`,
  );
  return `Held Meshtastic DMs:\n${lines.join("\n")}`;
}

export async function handleWeakDmApprove(ctx: CommandContext): Promise<CommandResult> {
  if (!isWeakDmApprover(ctx)) {
    return { text: weakDmRefusal(ctx) };
  }
  const code = normalizeWeakDmCode(ctx.args);
  if (!code) {
    return { text: listText() };
  }
  const entry = takeHeldWeakDm(code);
  if (!entry) {
    return { text: `No held message with code ${code}. It may have expired or been handled.` };
  }
  const release = getWeakDmReleaser(entry.accountId);
  if (!release) {
    return {
      text: `Meshtastic account ${entry.accountId} is not running, so message ${code} from ${entry.senderId} was discarded.`,
    };
  }
  if (entry.unconfirmedKeySha256) {
    void release(entry.message, { ownerAcceptedKey: true }).catch(() => undefined);
    return {
      text:
        `Accepted key fp=${entry.unconfirmedKeySha256.slice(0, 12)} for ${entry.senderId} and released message ${code} ` +
        `to the agent. The approval of this node is valid for this key only; the gateway log confirms it.`,
    };
  }
  // The agent turn runs in the background; the releaser logs its own errors.
  void release(entry.message).catch(() => undefined);
  return {
    text:
      `Released message ${code} from ${entry.senderId} to the agent. Only this message was approved; ` +
      `the sender is still not proven, and a reply may not reach it if the node has no PKI key for it.`,
  };
}

export async function handleWeakDmDeny(ctx: CommandContext): Promise<CommandResult> {
  if (!isWeakDmApprover(ctx)) {
    return { text: weakDmRefusal(ctx) };
  }
  const code = normalizeWeakDmCode(ctx.args);
  if (!code) {
    return { text: listText() };
  }
  const entry = takeHeldWeakDm(code);
  if (!entry) {
    return { text: `No held message with code ${code}. It may have expired or been handled.` };
  }
  return { text: `Discarded message ${code} from ${entry.senderId}. The agent never saw it.` };
}

export function registerWeakDmCommands(api: CommandApi): void {
  if (typeof api.registerCommand !== "function") {
    return;
  }
  api.registerCommand({
    name: "meshtastic_approve",
    description: "Owner only: release one held Meshtastic DM (code) and accept its key where asked, or list held DMs",
    acceptsArgs: true,
    requireAuth: true,
    requiredScopes: [OWNER_COMMAND_SCOPE],
    handler: handleWeakDmApprove,
  });
  api.registerCommand({
    name: "meshtastic_deny",
    description: "Owner only: discard one held Meshtastic DM (code), or list held DMs",
    acceptsArgs: true,
    requireAuth: true,
    requiredScopes: [OWNER_COMMAND_SCOPE],
    handler: handleWeakDmDeny,
  });
}
