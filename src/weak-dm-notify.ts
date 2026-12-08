import {
  enqueueSystemEvent,
  resolveMainSessionKeyFromConfig,
} from "openclaw/plugin-sdk/system-event-runtime";

type SessionEventReceipt = {
  accepted: Promise<{ ok: boolean; error?: string }>;
};

type SessionEventSystem = {
  captureSessionEventTarget?: (agentId: string, sessionKey: string) => Promise<unknown>;
  enqueueSessionEvent?: (
    text: string,
    options: { agentId: string; sessionKey: string; expectedTarget?: unknown; contextKey?: string },
  ) => SessionEventReceipt;
};

export type OwnerNoticeResult = "turn" | "queued" | "failed";

function agentIdOfSessionKey(sessionKey: string): string | undefined {
  const match = /^agent:([^:]+):/.exec(sessionKey);
  return match?.[1];
}

/**
 * Tell the owner in the main session. On hosts with session events
 * (OpenClaw 12.x) this starts a main-session turn, so the agent passes the
 * notice to the owner on the main session's channel. On older hosts it queues
 * a passive system note that the agent reads on its next main-session turn.
 * Never throws.
 */
export async function notifyOwnerInMainSession(params: {
  system: unknown;
  text: string;
  contextKey: string;
  log?: (line: string) => void;
}): Promise<OwnerNoticeResult> {
  let sessionKey: string;
  try {
    sessionKey = resolveMainSessionKeyFromConfig();
  } catch (err) {
    params.log?.(`meshtastic: owner notice has no main session (${String(err)})`);
    return "failed";
  }
  const system = (params.system ?? {}) as SessionEventSystem;
  const agentId = agentIdOfSessionKey(sessionKey);
  if (
    agentId &&
    typeof system.enqueueSessionEvent === "function" &&
    typeof system.captureSessionEventTarget === "function"
  ) {
    try {
      const expectedTarget = await system.captureSessionEventTarget(agentId, sessionKey);
      const receipt = system.enqueueSessionEvent(params.text, {
        agentId,
        sessionKey,
        expectedTarget,
        contextKey: params.contextKey,
      });
      const admission = await receipt.accepted;
      if (admission.ok) {
        return "turn";
      }
      params.log?.(`meshtastic: owner notice turn refused (${admission.error ?? "unknown"}); queueing a note`);
    } catch (err) {
      params.log?.(`meshtastic: owner notice turn failed (${String(err)}); queueing a note`);
    }
  }
  try {
    const queued = enqueueSystemEvent(params.text, { sessionKey, contextKey: params.contextKey });
    return queued ? "queued" : "failed";
  } catch (err) {
    params.log?.(`meshtastic: owner notice not queued (${String(err)})`);
    return "failed";
  }
}
