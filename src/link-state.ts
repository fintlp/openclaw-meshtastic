/** Connection between the gateway and the radio, for the dashboard. In memory: counted since the gateway started. */
type LinkState = { connected: boolean; sinceMs: number; connects: number };

const links = new Map<string, LinkState>();

export function noteLinkState(accountId: string, connected: boolean, nowMs = Date.now()): void {
  const prev = links.get(accountId);
  if (prev?.connected === connected) {
    return;
  }
  links.set(accountId, { connected, sinceMs: nowMs, connects: (prev?.connects ?? 0) + (connected ? 1 : 0) });
}

export function readLinkState(accountId: string): { connected: boolean; since: string; restarts: number } | undefined {
  const link = links.get(accountId);
  return link && { connected: link.connected, since: new Date(link.sinceMs).toISOString(), restarts: Math.max(0, link.connects - 1) };
}

/** @internal */
export function resetLinkStateForTests(): void {
  links.clear();
}
