import { Mesh } from "@meshtastic/protobufs";

/**
 * Spacing between text packets on one radio connection.
 *
 * The firmware accepts one TEXT_MESSAGE_APP packet from its client every two
 * seconds and refuses the next one with Routing_Error.RATE_LIMIT_EXCEEDED
 * (PhoneAPI::handleToRadioPacket, the same in 2.7.26 and 2.8.3). The limit
 * covers every text to every recipient. Without spacing, part two of an answer
 * is refused whenever the ACK of part one arrives within two seconds, and so
 * are two answers that go out at the same time.
 */
export const TEXT_SPACING_MS = 2_300;

type Pacer = { tail: Promise<void>; lastSentAt: number };

/** Keyed by connection: the radio counts per client connection too. */
const pacers = new WeakMap<object, Pacer>();
let spacingMs = TEXT_SPACING_MS;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves when the radio takes the next text. Callers are served in order. */
async function waitForTextSlot(connection: object): Promise<void> {
  if (spacingMs <= 0) {
    return;
  }
  let pacer = pacers.get(connection);
  if (!pacer) {
    pacer = { tail: Promise.resolve(), lastSentAt: Number.NEGATIVE_INFINITY };
    pacers.set(connection, pacer);
  }
  const own = pacer;
  const slot = own.tail.then(async () => {
    // Monotonic clock: a change of the system time must not stretch the wait.
    const wait = own.lastSentAt + spacingMs - performance.now();
    if (wait > 0) {
      await sleep(wait);
    }
    own.lastSentAt = performance.now();
  });
  own.tail = slot;
  await slot;
}

/** The radio refused the packet before it went on air (send.ts keeps the library's error as cause). */
function isRateLimitRefusal(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause as { error?: unknown } | null | undefined) : undefined;
  return cause?.error === Mesh.Routing_Error.RATE_LIMIT_EXCEEDED;
}

/**
 * Hand one text packet to the radio, in its slot. A rate limit refusal is
 * retried once: the radio dropped that packet before sending it, so nothing
 * goes on air twice. Any other error is passed on. `send` builds a new packet
 * on every call.
 */
export async function sendPacedText(connection: object, send: () => Promise<number>): Promise<number> {
  await waitForTextSlot(connection);
  try {
    return await send();
  } catch (error) {
    if (!isRateLimitRefusal(error)) {
      throw error;
    }
  }
  await waitForTextSlot(connection);
  return await send();
}

/** @internal Tests with a simulated radio do not need the real spacing. */
export function setTextSpacingForTests(ms: number = TEXT_SPACING_MS): void {
  spacingMs = ms;
}
