import { removeGroupAlertFeeds } from "./group-alerts.js";
import { clearGroupLogFile, describeGroupLogFile, listGroupLogPaths } from "./group-log.js";
import { isWeakDmApprover, OWNER_COMMAND_SCOPE, weakDmRefusal } from "./weak-dm-commands.js";

/**
 * Owner command to clear the group log after reading a summary (#133):
 *
 *   /meshtastic_log_clear                show what is stored, no change
 *   /meshtastic_log_clear until <time>   delete entries received at or before <time> (ISO 8601)
 *   /meshtastic_log_clear all            delete everything
 *
 * Clearing also deletes the keyword alert feed. Only an owner may use it, and
 * never from a mesh channel. groupLog.retentionHours stays the hard upper limit.
 */

type CommandContext = Parameters<typeof isWeakDmApprover>[0];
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

export const LOG_CLEAR_COMMAND = "meshtastic_log_clear";

const USAGE =
  `Usage: /${LOG_CLEAR_COMMAND} until <time> (ISO 8601, for example 2026-01-31T18:00:00Z) ` +
  `deletes entries received at or before that time (UTC unless the time has an offset); /${LOG_CLEAR_COMMAND} all deletes everything.`;

function shortTime(iso?: string): string {
  return iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "-";
}

function statusText(): string {
  const paths = listGroupLogPaths();
  let entries = 0;
  let reactions = 0;
  let oldest: string | undefined;
  let newest: string | undefined;
  for (const path of paths) {
    const d = describeGroupLogFile(path);
    entries += d.entries;
    reactions += d.reactions;
    if (d.oldest && (!oldest || d.oldest < oldest)) {
      oldest = d.oldest;
    }
    if (d.newest && (!newest || d.newest > newest)) {
      newest = d.newest;
    }
  }
  if (entries === 0) {
    return `The Meshtastic group log is empty. ${USAGE}`;
  }
  const messages = entries - reactions;
  return (
    `The Meshtastic group log holds ${messages} message${messages === 1 ? "" : "s"}` +
    (reactions > 0 ? ` and ${reactions} reaction${reactions === 1 ? "" : "s"}` : "") +
    ", " +
    `from ${shortTime(oldest)} to ${shortTime(newest)}. ${USAGE}`
  );
}

/** Parse "until <iso>", a bare ISO time, or "all". Undefined means show status. */
export function parseLogClearArgs(args?: string): { kind: "all" } | { kind: "until"; untilMs: number } | { kind: "status" } | { kind: "invalid" } {
  const words = (args ?? "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    return { kind: "status" };
  }
  if (words.length === 1 && words[0]!.toLowerCase() === "all") {
    return { kind: "all" };
  }
  const rest = words[0]!.toLowerCase() === "until" ? words.slice(1) : words;
  if (rest.length !== 1 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(rest[0]!)) {
    return { kind: "invalid" };
  }
  // The command speaks UTC (summaries print UTC times), so a time without an
  // offset is UTC, not the gateway's local time.
  const raw = rest[0]!;
  const untilMs = Date.parse(/(?:z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw}Z`);
  return Number.isFinite(untilMs) ? { kind: "until", untilMs } : { kind: "invalid" };
}

export async function handleLogClear(ctx: CommandContext): Promise<CommandResult> {
  if (!isWeakDmApprover(ctx)) {
    return { text: weakDmRefusal(ctx) };
  }
  const parsed = parseLogClearArgs(ctx.args);
  if (parsed.kind === "status") {
    return { text: statusText() };
  }
  if (parsed.kind === "invalid") {
    return { text: `Nothing was deleted. ${USAGE}` };
  }
  const untilMs = parsed.kind === "until" ? parsed.untilMs : undefined;
  let removed = 0;
  let kept = 0;
  try {
    for (const path of listGroupLogPaths()) {
      const r = clearGroupLogFile(path, untilMs);
      removed += r.removed;
      kept += r.kept;
    }
    removeGroupAlertFeeds();
  } catch (err) {
    return {
      text: `Clearing the Meshtastic group log failed: ${err instanceof Error ? err.message : String(err)}. Deleted so far: ${removed}.`,
    };
  }
  const scope = untilMs === undefined ? "all entries" : `entries up to ${shortTime(new Date(untilMs).toISOString())}`;
  return {
    text: `Deleted ${removed} ${removed === 1 ? "entry" : "entries"} from the Meshtastic group log (${scope}); ${kept} newer kept. The keyword alert feed was cleared too.`,
  };
}

export function registerLogCommands(api: CommandApi): void {
  if (typeof api.registerCommand !== "function") {
    return;
  }
  api.registerCommand({
    name: LOG_CLEAR_COMMAND,
    description: "Owner only: show or delete stored Meshtastic group log messages (until <time> | all)",
    acceptsArgs: true,
    requireAuth: true,
    requiredScopes: [OWNER_COMMAND_SCOPE],
    handler: handleLogClear,
  });
}
