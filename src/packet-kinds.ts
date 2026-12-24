/**
 * How many packets of each kind the node reported in the last 24 hours, for
 * the dashboard feed. Counts only, in memory: no sender, no channel and no
 * content. A restart of the gateway starts again. Nothing here can transmit.
 */

export type PacketKind = "text" | "position" | "telemetry" | "name" | "request" | "confirmation" | "path" | "other" | "hidden";

export type PacketKinds = {
  /** Seconds that the counts cover, at most one day. */
  sinceS: number;
  counts: Partial<Record<PacketKind, number>>;
};

const HOUR_MS = 3_600_000;
const HOURS = 24;

type Tally = { startedMs: number; hours: Map<number, Map<PacketKind, number>> };

const tallies = new Map<string, Tally>();

/** By port number (meshtastic/portnums.proto). */
const KIND_BY_PORT: Record<number, PacketKind> = {
  1: "text", // TEXT_MESSAGE_APP
  3: "position", // POSITION_APP
  4: "name", // NODEINFO_APP
  5: "confirmation", // ROUTING_APP
  7: "text", // TEXT_MESSAGE_COMPRESSED_APP
  67: "telemetry", // TELEMETRY_APP
  70: "path", // TRACEROUTE_APP
};

/** What a raw MeshPacket carries. "hidden": encrypted with a key that this node does not have. */
export function packetKindOf(payloadVariant: unknown): PacketKind {
  const variant = payloadVariant as { case?: unknown; value?: { portnum?: unknown } } | undefined;
  if (variant?.case !== "decoded") return "hidden";
  const port = variant.value?.portnum;
  return (typeof port === "number" ? KIND_BY_PORT[port] : undefined) ?? "other";
}

export function countPacket(accountId: string, kind: PacketKind, nowMs: number = Date.now()): void {
  let tally = tallies.get(accountId);
  if (!tally) {
    tally = { startedMs: nowMs, hours: new Map() };
    tallies.set(accountId, tally);
  }
  const hour = Math.floor(nowMs / HOUR_MS);
  let counts = tally.hours.get(hour);
  if (!counts) {
    counts = new Map();
    tally.hours.set(hour, counts);
    for (const old of tally.hours.keys()) {
      if (old <= hour - HOURS) tally.hours.delete(old);
    }
  }
  counts.set(kind, (counts.get(kind) ?? 0) + 1);
}

/** The counts of the last 24 hours, or undefined while there are none. */
export function packetKinds(accountId: string, nowMs: number = Date.now()): PacketKinds | undefined {
  const tally = tallies.get(accountId);
  if (!tally) return undefined;
  const oldest = Math.floor(nowMs / HOUR_MS) - HOURS;
  const total: PacketKinds["counts"] = {};
  for (const [hour, counts] of tally.hours) {
    if (hour <= oldest) continue;
    for (const [kind, count] of counts) total[kind] = (total[kind] ?? 0) + count;
  }
  if (Object.keys(total).length === 0) return undefined;
  return { sinceS: Math.max(0, Math.round(Math.min(nowMs - tally.startedMs, HOURS * HOUR_MS) / 1000)), counts: total };
}

/** @internal */
export function resetPacketKindsForTests(): void {
  tallies.clear();
}
