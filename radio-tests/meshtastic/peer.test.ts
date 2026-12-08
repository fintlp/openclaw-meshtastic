import { Protobuf } from "@meshtastic/core";
import { describe, expect, it } from "vitest";
import { PeerAirtimeGuard } from "../core/airtime-guard.js";
import { SafetyStop, sleep } from "../core/util.js";
import { MeshtasticPeer } from "./peer.js";

type Desc = { fields: Array<{ localName: string; number: number; fieldKind: string; scalar?: number; message?: Desc; repeated?: boolean }> };

/** Generic proto3 encoder driven by the official descriptors (enough for this fake). */
function enc(schema: Desc, obj: Record<string, unknown>): Uint8Array {
  const out: number[] = [];
  const varint = (v: number): void => {
    let x = v >>> 0 === v ? v : v < 0 ? 2 ** 32 + v : v;
    while (x > 0x7f) {
      out.push((x & 0x7f) | 0x80);
      x = Math.floor(x / 128);
    }
    out.push(x);
  };
  for (const [k, v] of Object.entries(obj)) {
    const f = schema.fields.find((x) => x.localName === k);
    if (!f) throw new Error(`no field ${k}`);
    if (f.fieldKind === "message") {
      const inner = enc(f.message!, v as Record<string, unknown>);
      varint(f.number * 8 + 2);
      varint(inner.length);
      out.push(...inner);
    } else if (f.scalar === 12 || f.scalar === 9) {
      const bytes = typeof v === "string" ? new TextEncoder().encode(v) : (v as Uint8Array);
      varint(f.number * 8 + 2);
      varint(bytes.length);
      out.push(...bytes);
    } else if (f.scalar === 7) {
      varint(f.number * 8 + 5);
      const n = (v as number) >>> 0;
      out.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
    } else {
      varint(f.number * 8);
      varint(typeof v === "boolean" ? (v ? 1 : 0) : (v as number));
    }
  }
  return Uint8Array.from(out);
}

const FR = Protobuf.Mesh.FromRadioSchema as unknown as Desc;
const PEER = 0x11223344;
const GW = 0x0a0b0c0d;

/** Pull want_config_id (ToRadio field 3, varint) out of a client frame. */
function wantConfigId(frame: Uint8Array): number | undefined {
  if (frame[0] !== 3 * 8) return undefined;
  let v = 0;
  let shift = 0;
  for (let i = 1; i < frame.length; i++) {
    v += (frame[i]! & 0x7f) * 2 ** shift;
    if (frame[i]! < 0x80) return v;
    shift += 7;
  }
  return undefined;
}

function fakeTransport(opts: { licensed?: boolean }) {
  const written: Uint8Array[] = [];
  let push!: (bytes: Uint8Array) => void;
  const fromDevice = new ReadableStream<{ type: "packet"; data: Uint8Array }>({
    start(controller) {
      push = (data) => controller.enqueue({ type: "packet", data });
    },
  });
  const toDevice = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(chunk);
      const id = wantConfigId(chunk);
      if (id !== undefined) {
        setTimeout(() => {
          push(enc(FR, { myInfo: { myNodeNum: PEER } }));
          push(enc(FR, { nodeInfo: { num: PEER, user: { longName: "peer", isLicensed: !!opts.licensed } } }));
          push(enc(FR, { nodeInfo: { num: GW, user: { longName: "Verax GW", publicKey: new Uint8Array(32).fill(7) } } }));
          push(enc(FR, { config: { lora: { usePreset: true, modemPreset: 0, region: 3, hopLimit: 3, txEnabled: true } } }));
          push(enc(FR, { channel: { index: 0, role: 1, settings: { psk: Uint8Array.from([1]), name: "" } } }));
          push(enc(FR, { configCompleteId: id }));
        }, 10);
      }
    },
  });
  return { transport: { toDevice, fromDevice, disconnect: async () => undefined }, written, push: (b: Uint8Array) => push(b) };
}

async function connected(opts: { licensed?: boolean } = {}) {
  const fake = fakeTransport(opts);
  const guard = new PeerAirtimeGuard({ perRunMs: 60_000, perHourMs: 120_000 });
  const peer = new MeshtasticPeer({ transport: "tcp", host: "x", port: 4403, baudRate: 115200, hopLimit: 0 }, guard, () => undefined);
  peer.transportFactory = async () => fake.transport as never;
  await peer.connect(5_000);
  peer.allowedDestination = GW;
  return { peer, fake, guard };
}

describe("MeshtasticPeer against a fake transport speaking the official protobufs", () => {
  it("reads its node number, LoRa config, primary channel and the gateway's key from the config download", async () => {
    const { peer } = await connected();
    expect(peer.myNodeNum).toBe(PEER);
    expect(peer.lora).toMatchObject({ region: 3, modemPreset: 0 });
    expect(peer.primaryChannel?.psk).toEqual(Uint8Array.from([1]));
    expect(peer.nodes.get(GW)?.publicKey?.length).toBe(32);
    expect(peer.radio.spreadingFactor).toBe(11);
    await peer.disconnect();
  });

  it("writes the hand-built frame for DMs and channel-key DMs, charging airtime first", async () => {
    const { peer, fake, guard } = await connected();
    const before = fake.written.length;
    const id = await peer.sendDm(GW, "RT ABC", { what: "dm", id: 4242 });
    expect(id).toBe(4242);
    const weakId = await peer.sendChannelKeyDm(GW, "RT weak", "weak");
    const frames = fake.written.slice(before);
    expect(frames).toHaveLength(2);
    expect(frames[0]![0]).toBe(0x0a); // ToRadio.packet
    expect(Buffer.from(frames[0]!).includes(Buffer.from("RT ABC"))).toBe(true);
    expect(Buffer.from(frames[1]!).includes(Buffer.from("RT weak"))).toBe(false); // encrypted
    expect(weakId).toBeGreaterThan(0);
    expect(guard.usedThisRunMs).toBeGreaterThan(0);
    await peer.disconnect();
  }, 20_000);

  it("records DMs it hears, with PKI flag, reply id and emoji", async () => {
    const { peer, fake } = await connected();
    fake.push(enc(FR, { packet: { from: GW, to: PEER, id: 77, pkiEncrypted: true, hopStart: 3, hopLimit: 3, decoded: { portnum: 1, payload: new TextEncoder().encode("ABCDEF"), replyId: 4242 } } }));
    for (let i = 0; i < 40 && peer.heard.length === 0; i++) await sleep(25);
    expect(peer.textsFrom(GW, 0)[0]).toMatchObject({ id: 77, text: "ABCDEF", pkiEncrypted: true, replyId: 4242 });
    await peer.disconnect();
  });

  it("never sends to another node, and refuses to transmit from a ham-mode radio", async () => {
    const { peer } = await connected();
    await expect(peer.sendDm(0x55555555, "x", { what: "wrong" })).rejects.toThrow(SafetyStop);
    await peer.disconnect();
    const ham = await connected({ licensed: true });
    await expect(ham.peer.sendDm(GW, "x", { what: "ham" })).rejects.toThrow(/licensed/);
    await ham.peer.disconnect();
  });
});
