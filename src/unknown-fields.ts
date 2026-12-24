/**
 * Read protobuf fields that the bundled @meshtastic/protobufs (2.7.8, inside
 * @meshtastic/core 2.6.7) does not know yet (#90).
 *
 * protobuf-es keeps every field it cannot map in `$unknown` as
 * `{ no, wireType, data }`, where `data` holds the raw value bytes after the
 * tag. The library decodes FromRadio with unknown-field reading on (the
 * protobuf-es default), so newer firmware fields survive into the decoded
 * objects the device events hand us.
 *
 * Fields read here (checked against meshtastic/protobufs v2.8.3):
 * - MeshPacket.xeddsa_signed, field 22, bool (mesh.proto)
 * - MeshPacket.transport_mechanism, field 21, enum (mesh.proto)
 * - ChannelSettings.use_aead, field 8, bool (channel.proto)
 * - LocalStats.num_tx_dropped, field 14, uint32 (telemetry.proto)
 * - LocalStats.noise_floor, field 15, int32 (telemetry.proto)
 *
 * Every reader is fail safe: anything malformed, missing or of the wrong wire
 * type reads as "not set" and never throws. A bool is "set" only when the
 * firmware wrote a non-zero varint, so an unknown flag can never be invented
 * from garbage.
 *
 * When the protobufs are upgraded (#32) the same fields arrive as named
 * properties (`xeddsaSigned`, `useAead`). The readers prefer a named boolean
 * property, so they keep working after the upgrade without a code change.
 */

export const MESH_PACKET_XEDDSA_SIGNED_FIELD = 22;
export const MESH_PACKET_TRANSPORT_MECHANISM_FIELD = 21;
export const CHANNEL_SETTINGS_USE_AEAD_FIELD = 8;
export const LOCAL_STATS_NUM_TX_DROPPED_FIELD = 14;
export const LOCAL_STATS_NOISE_FLOOR_FIELD = 15;

const WIRE_TYPE_VARINT = 0;
/** A varint is at most 10 bytes on the wire. */
const MAX_VARINT_BYTES = 10;

type UnknownField = { no?: unknown; wireType?: unknown; data?: unknown };

/**
 * Decode one varint as an unsigned 64-bit value. Returns null when the bytes
 * are not exactly one well-formed varint.
 */
function readVarint(data: Uint8Array): bigint | null {
  if (data.length === 0 || data.length > MAX_VARINT_BYTES) {
    return null;
  }
  let value = 0n;
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i]!;
    const last = i === data.length - 1;
    // Every byte but the last must have the continuation bit; the last must not.
    if (last === ((byte & 0x80) !== 0)) {
      return null;
    }
    value |= BigInt(byte & 0x7f) << BigInt(7 * i);
  }
  return value;
}

/**
 * The last readable varint of a field among a decoded message's unknown
 * fields. Protobuf rules: the last occurrence wins. Undefined when the field
 * is absent or no occurrence is readable.
 */
function readUnknownVarint(message: unknown, fieldNo: number): bigint | undefined {
  try {
    if (!message || typeof message !== "object") {
      return undefined;
    }
    const unknown = (message as { $unknown?: unknown }).$unknown;
    if (!Array.isArray(unknown)) {
      return undefined;
    }
    let result: bigint | undefined;
    for (const entry of unknown as UnknownField[]) {
      if (!entry || typeof entry !== "object" || entry.no !== fieldNo) {
        continue;
      }
      if (entry.wireType !== WIRE_TYPE_VARINT || !(entry.data instanceof Uint8Array)) {
        continue;
      }
      const value = readVarint(entry.data);
      if (value !== null) {
        result = value;
      }
    }
    return result;
  } catch {
    // A hostile getter or proxy must never reach the packet handlers.
    return undefined;
  }
}

/** Read a bool field from a decoded message's unknown fields. */
export function readUnknownBool(message: unknown, fieldNo: number): boolean | undefined {
  const value = readUnknownVarint(message, fieldNo);
  return value === undefined ? undefined : value !== 0n;
}

/** Read an int32 field. A negative value is ten bytes long on the wire. */
export function readUnknownInt32(message: unknown, fieldNo: number): number | undefined {
  const value = readUnknownVarint(message, fieldNo);
  return value === undefined ? undefined : Number(BigInt.asIntN(32, value));
}

/** Read a uint32 field. */
export function readUnknownUint32(message: unknown, fieldNo: number): number | undefined {
  const value = readUnknownVarint(message, fieldNo);
  return value === undefined ? undefined : Number(BigInt.asUintN(32, value));
}

function readFlag(message: unknown, property: string, fieldNo: number): boolean {
  try {
    if (!message || typeof message !== "object") {
      return false;
    }
    const named = (message as Record<string, unknown>)[property];
    if (typeof named === "boolean") {
      return named;
    }
  } catch {
    return false;
  }
  return readUnknownBool(message, fieldNo) === true;
}

/**
 * MeshPacket.xeddsa_signed: the attached node verified an XEdDSA signature on
 * this packet with the key its node database holds for the sender (firmware
 * 2.8+). The firmware clears any inbound value before it verifies, so the
 * flag is the node's own verdict. False when absent or unreadable.
 */
export function readXeddsaSigned(meshPacket: unknown): boolean {
  return readFlag(meshPacket, "xeddsaSigned", MESH_PACKET_XEDDSA_SIGNED_FIELD);
}

/** MeshPacket.TransportMechanism.TRANSPORT_LORA */
const TRANSPORT_LORA = 1;

/**
 * MeshPacket.transport_mechanism is TRANSPORT_LORA: the radio marks the packet
 * as heard over its own LoRa receiver. False when absent or unreadable.
 */
export function readIsLoraPacket(meshPacket: unknown): boolean {
  try {
    if (!meshPacket || typeof meshPacket !== "object") {
      return false;
    }
    const { transportMechanism, $unknown } = meshPacket as { transportMechanism?: unknown; $unknown?: unknown };
    if (typeof transportMechanism === "number") {
      return transportMechanism === TRANSPORT_LORA;
    }
    if (!Array.isArray($unknown)) {
      return false;
    }
    const last = ($unknown as UnknownField[])
      .filter((f) => f?.no === MESH_PACKET_TRANSPORT_MECHANISM_FIELD && f.wireType === WIRE_TYPE_VARINT)
      .at(-1)?.data;
    return last instanceof Uint8Array && last.length === 1 && last[0] === TRANSPORT_LORA;
  } catch {
    return false;
  }
}

/**
 * ChannelSettings.use_aead: the channel uses AES-CCM with a 12-byte
 * authentication tag (firmware 2.8+, experimental). False when absent or
 * unreadable, which is also what older firmware means.
 */
export function readUseAead(channelSettings: unknown): boolean {
  return readFlag(channelSettings, "useAead", CHANNEL_SETTINGS_USE_AEAD_FIELD);
}
