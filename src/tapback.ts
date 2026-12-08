/**
 * Tapback (emoji reaction) detection for inbound Meshtastic text.
 *
 * A Meshtastic tapback is a TEXT_MESSAGE_APP packet whose Data.emoji flag is
 * set and whose Data.replyId names the message it reacts to. The payload is
 * just the emoji. @meshtastic/core 2.6.7 strips both fields before it
 * dispatches onMessagePacket, so without this marker a thumbs-up on one of
 * the agent's replies reaches the plugin as an ordinary text message and can
 * start a full agent turn (and a reply that costs airtime).
 *
 * The raw onMeshPacket event fires synchronously before the typed events
 * (the same invariant the PKI provenance map relies on), so the monitor marks
 * reactions here and consumes the mark when the typed text event arrives.
 * Keyed by (from, id): packet ids are per-node counters, never unique alone.
 */

/** PortNum.TEXT_MESSAGE_APP in the Meshtastic protobufs. */
const TEXT_MESSAGE_APP = 1;

const MAX_ENTRIES = 500;

export type TapbackMark = {
  /** Packet id of the message the reaction points at (0 when absent). */
  replyId: number;
};

type DecodedData = {
  portnum?: unknown;
  emoji?: unknown;
  replyId?: unknown;
};

/**
 * Returns the reaction facts when a decoded Data payload is a tapback, else
 * null. Pure: exported for tests.
 */
export function tapbackFromDecoded(data: unknown): TapbackMark | null {
  if (!data || typeof data !== "object") {
    return null;
  }
  const decoded = data as DecodedData;
  if (decoded.portnum !== TEXT_MESSAGE_APP) {
    return null;
  }
  if (typeof decoded.emoji !== "number" || decoded.emoji === 0) {
    return null;
  }
  const replyId =
    typeof decoded.replyId === "number" && Number.isFinite(decoded.replyId) ? decoded.replyId : 0;
  return { replyId };
}

/** Bounded per-monitor store of packets that were marked as tapbacks. */
export class TapbackMarks {
  private readonly marks = new Map<string, TapbackMark>();

  private static key(from: number, id: number): string {
    return `${from}:${id}`;
  }

  mark(from: number, id: number, mark: TapbackMark): void {
    const key = TapbackMarks.key(from, id);
    this.marks.delete(key);
    this.marks.set(key, mark);
    if (this.marks.size > MAX_ENTRIES) {
      const oldest = this.marks.keys().next().value;
      if (oldest !== undefined) {
        this.marks.delete(oldest);
      }
    }
  }

  /** Reads and removes the mark: one packet, one read. */
  consume(from: number, id: number): TapbackMark | undefined {
    const key = TapbackMarks.key(from, id);
    const mark = this.marks.get(key);
    if (mark) {
      this.marks.delete(key);
    }
    return mark;
  }

  get size(): number {
    return this.marks.size;
  }
}
