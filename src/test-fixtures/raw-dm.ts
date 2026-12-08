// Test helpers for the PKI DM send path (issue #91). DMs leave through
// MeshDevice.sendRaw as a hand-encoded ToRadio frame; these helpers decode
// that frame with the official schema bundled in @meshtastic/core and the
// @bufbuild/protobuf runtime it was generated for, so the tests check the
// wire bytes independently of the encoder under test.
import { fromBinary } from "@bufbuild/protobuf";
import { Protobuf } from "@meshtastic/core";
import { vi } from "vitest";

export type DecodedDm = {
  id: number;
  to: number;
  from: number;
  channel: number;
  wantAck: boolean;
  pkiEncrypted: boolean;
  publicKey: Uint8Array;
  portnum: number;
  text: string;
  replyId: number;
};

type AnyMessage = Record<string, unknown>;

export function decodeToRadioDm(bytes: Uint8Array): DecodedDm {
  const schema = (Protobuf as unknown as { Mesh: { ToRadioSchema: unknown } }).Mesh.ToRadioSchema;
  const toRadio = fromBinary(schema as never, bytes) as AnyMessage;
  const variant = toRadio.payloadVariant as { case?: string; value?: AnyMessage };
  if (variant.case !== "packet" || !variant.value) {
    throw new Error(`ToRadio variant is ${String(variant.case)}, not packet`);
  }
  const packet = variant.value;
  const payloadVariant = packet.payloadVariant as { case?: string; value?: AnyMessage };
  if (payloadVariant.case !== "decoded" || !payloadVariant.value) {
    throw new Error("MeshPacket is not decoded");
  }
  const data = payloadVariant.value;
  return {
    id: packet.id as number,
    to: packet.to as number,
    from: packet.from as number,
    channel: packet.channel as number,
    wantAck: packet.wantAck as boolean,
    pkiEncrypted: packet.pkiEncrypted as boolean,
    publicKey: packet.publicKey as Uint8Array,
    portnum: data.portnum as number,
    text: new TextDecoder().decode(data.payload as Uint8Array),
    replyId: data.replyId as number,
  };
}

/**
 * A sendRaw mock that decodes each DM frame and forwards it to a
 * sendText-shaped mock as (text, to, wantAck, undefined, replyId), so tests
 * written against the old sendText DM path keep their assertions. The
 * forwarded mock's result (packet id, rejection, pending promise) becomes
 * the sendRaw result.
 */
export function rawSendVia(
  sendText: (...args: never[]) => Promise<number>,
): ReturnType<typeof vi.fn> & { frames: DecodedDm[] } {
  const frames: DecodedDm[] = [];
  const fn = vi.fn((bytes: Uint8Array, _id?: number) => {
    const dm = decodeToRadioDm(bytes);
    frames.push(dm);
    return (sendText as unknown as (...args: unknown[]) => Promise<number>)(
      dm.text,
      dm.to,
      dm.wantAck,
      undefined,
      dm.replyId || undefined,
    );
  });
  return Object.assign(fn, { frames });
}
