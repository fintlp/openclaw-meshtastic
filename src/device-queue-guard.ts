import type { MeshDevice } from "@meshtastic/core";

type Unsubscribe = () => void;
type Notifier = { subscribe: (fn: (value: never) => void) => unknown };

type QueueInternals = {
  push: (item: { id: number; data: Uint8Array }) => void;
  getState: () => ReadonlyArray<{ promise?: Promise<unknown> }>;
  ackNotifier?: Notifier;
  errorNotifier?: Notifier;
};

type XmodemInternals = { handlePacket: (packet: unknown) => Promise<unknown> };

/** Runs `fn` and returns the unsubscribe functions of all subscriptions it made. */
function collectSubscriptions(notifiers: Array<Notifier | undefined>, fn: () => void): Unsubscribe[] {
  const collected: Unsubscribe[] = [];
  const restore: Array<() => void> = [];
  for (const notifier of notifiers) {
    if (typeof notifier?.subscribe !== "function") {
      continue;
    }
    const original = notifier.subscribe;
    notifier.subscribe = (listener) => {
      const unsubscribe = original.call(notifier, listener);
      if (typeof unsubscribe === "function") {
        collected.push(unsubscribe as Unsubscribe);
      }
      return unsubscribe;
    };
    restore.push(() => {
      notifier.subscribe = original;
    });
  }
  try {
    fn();
  } finally {
    restore.forEach((undo) => undo());
  }
  return collected;
}

/**
 * Two faults in the send queue of @meshtastic/core 2.6.7, fixed on the device
 * instance:
 *  - Every queued packet has a promise that rejects when the radio refuses the
 *    packet or never acknowledges it. The library waits for that promise only
 *    after the whole queue is written. A refusal that arrives earlier, while
 *    another packet is still being written, is an unhandled rejection, and
 *    OpenClaw ends the gateway process on those. Each promise gets its own
 *    handler here. The sender still sees the refusal, because it waits on the
 *    same promise.
 *  - Every queued packet, heartbeats included, leaves two listeners behind for
 *    the life of the connection. They are removed once the packet is settled.
 *
 * The library also starts its file transfer handler (XModem) without waiting
 * for it, so its failures are swallowed here. The plugin transfers no files.
 */
export function installDeviceQueueGuard(device: MeshDevice): void {
  const queue = (device as unknown as { queue?: QueueInternals }).queue;
  // Test doubles and other library builds may not have the queue.
  if (typeof queue?.push === "function" && typeof queue.getState === "function") {
    const push = queue.push.bind(queue);
    queue.push = (item) => {
      const unsubscribe = collectSubscriptions([queue.ackNotifier, queue.errorNotifier], () =>
        push(item),
      );
      const settled = () => unsubscribe.forEach((stop) => stop());
      queue.getState().at(-1)?.promise?.then(settled, settled);
    };
  }

  const xModem = (device as unknown as { xModem?: XmodemInternals }).xModem;
  if (typeof xModem?.handlePacket === "function") {
    const handlePacket = xModem.handlePacket.bind(xModem);
    xModem.handlePacket = async (packet) => {
      try {
        return await handlePacket(packet);
      } catch {
        return undefined;
      }
    };
  }
}
