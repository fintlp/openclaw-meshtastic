/**
 * Own frame reader for the TCP and serial transports.
 *
 * The radio sends every FromRadio message as 0x94 0xC3, a two byte length and
 * the payload. The frame reader in @meshtastic/core 2.6.7 loses its place in
 * two cases and then delivers nothing for a long time, or never again on that
 * connection:
 *  - a 0x94 outside a frame that is not followed by 0xC3 (log text on a
 *    serial line, or a rest of a cut frame);
 *  - a payload that contains the bytes 0x94 0xC3, which is valid content. The
 *    library takes them for a new frame and waits for a made-up length.
 * The reader below only looks for the start bytes between frames, never
 * inside one, and refuses a length no radio sends, so it always finds the
 * next frame.
 */

const START_1 = 0x94;
const START_2 = 0xc3;
const HEADER_BYTES = 4;

/** Largest payload the firmware puts in one frame (MAX_TO_FROM_RADIO_SIZE). */
export const MAX_FRAME_PAYLOAD_BYTES = 512;

/**
 * Returns a function that takes the next bytes from the stream and returns
 * the payloads completed by them. Bytes between frames are dropped. Holds at
 * most one incomplete frame between calls.
 */
export function createFrameReader(): (chunk: Uint8Array) => Uint8Array[] {
  let rest: Uint8Array = new Uint8Array(0);
  return (chunk) => {
    let buffer = chunk;
    if (rest.length > 0) {
      buffer = new Uint8Array(rest.length + chunk.length);
      buffer.set(rest);
      buffer.set(chunk, rest.length);
    }
    const payloads: Uint8Array[] = [];
    let at = 0;
    for (;;) {
      at = buffer.indexOf(START_1, at);
      if (at === -1) {
        at = buffer.length;
        break;
      }
      const available = buffer.length - at;
      if (available >= 2 && buffer[at + 1] !== START_2) {
        at += 1;
        continue;
      }
      if (available < HEADER_BYTES) {
        break;
      }
      const length = (buffer[at + 2]! << 8) | buffer[at + 3]!;
      if (length > MAX_FRAME_PAYLOAD_BYTES) {
        at += 1;
        continue;
      }
      if (available < HEADER_BYTES + length) {
        break;
      }
      if (length > 0) {
        payloads.push(buffer.slice(at + HEADER_BYTES, at + HEADER_BYTES + length));
      }
      at += HEADER_BYTES + length;
    }
    // A copy, so a small rest does not keep a large chunk in memory.
    rest = buffer.slice(at);
    return payloads;
  };
}

type ByteSource = { push?: (chunk: unknown, encoding?: BufferEncoding) => boolean };

type StreamTransportInternals = {
  /** TransportNode (TCP). */
  socket?: ByteSource;
  /** TransportNodeSerial. */
  port?: ByteSource;
  fromDeviceController?: {
    enqueue: (output: { type: "packet"; data: Uint8Array }) => void;
  };
};

const EMPTY = Buffer.alloc(0);

/**
 * Put the reader above in front of the library's: the incoming bytes are read
 * here, complete payloads go straight to the transport's output, and the
 * library's own reader gets an empty chunk instead. End, errors and status
 * changes keep their normal path. Call it in the same tick as the transport's
 * create() resolves, before any bytes can arrive. Returns false and changes
 * nothing when the transport does not have the expected shape.
 */
export function installStreamFraming(transport: unknown): boolean {
  const internals = transport as StreamTransportInternals | undefined;
  const source = internals?.socket ?? internals?.port;
  if (
    !source ||
    typeof source.push !== "function" ||
    typeof internals?.fromDeviceController?.enqueue !== "function"
  ) {
    return false;
  }
  const read = createFrameReader();
  const push = source.push.bind(source);
  source.push = (chunk, encoding) => {
    if (!(chunk instanceof Uint8Array)) {
      return push(chunk, encoding);
    }
    try {
      for (const data of read(chunk)) {
        internals.fromDeviceController?.enqueue({ type: "packet", data });
      }
    } catch {
      // The output is already closed (disconnect). This runs in the socket's
      // read callback, where a throw would end the whole process.
    }
    return push(EMPTY);
  };
  return true;
}
