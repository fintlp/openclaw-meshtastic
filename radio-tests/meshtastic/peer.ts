/**
 * The Meshtastic test peer: one of the operator's own nodes, never the gateway's.
 * It talks to its own radio over TCP 4403 or USB serial with the same
 * @meshtastic/core stack the plugin uses, and only ever sends DMs to the
 * gateway node with hop_limit 0 (no relay) and no ACK request.
 */
import { MeshDevice, Types } from "@meshtastic/core";
import { meshtasticPacketMs, meshtasticRadioFromLoraConfig, MESHTASTIC_FALLBACK_RADIO } from "../../src/lora-radio.js";
import type { LoraRadio } from "../../src/airtime.js";
import type { PeerAirtimeGuard } from "../core/airtime-guard.js";
import { SafetyStop, sleep } from "../core/util.js";
import {
  PORT_TEXT_MESSAGE_APP,
  PRESET_CHANNEL_NAMES,
  channelEncrypt,
  channelHash,
  encodeData,
  encodeToRadioPacket,
  expandPsk,
  randomPacketId,
} from "./frames.js";

export type PeerConfig = {
  transport: "tcp" | "serial";
  host?: string;
  port: number;
  serialPath?: string;
  baudRate: number;
  hopLimit: number;
};

export type HeardPacket = {
  from: number;
  to: number;
  id: number;
  at: number;
  portnum: number;
  text?: string;
  payload: Uint8Array;
  replyId: number;
  emoji: number;
  pkiEncrypted: boolean;
  hopStart: number;
  hopLimit: number;
  channel: number;
};

export type NodeSeen = { num: number; publicKey?: Uint8Array; longName?: string };

export class MeshtasticPeer {
  device?: MeshDevice;
  myNodeNum?: number;
  firmwareVersion?: string;
  lora?: { region?: number; modemPreset?: number; usePreset?: boolean; hopLimit?: number; txEnabled?: boolean; bandwidth?: number; spreadFactor?: number; codingRate?: number };
  primaryChannel?: { name: string; psk: Uint8Array };
  isLicensed?: boolean;
  readonly nodes = new Map<number, NodeSeen>();
  readonly heard: HeardPacket[] = [];
  airUtilTx?: number;
  channelUtil?: number;
  /** The only node this peer may send to (the gateway radio). Set by the runner. */
  allowedDestination?: number;
  private configured = false;

  constructor(
    private readonly cfg: PeerConfig,
    private readonly guard: PeerAirtimeGuard,
    private readonly log: (line: string) => void,
  ) {}

  get radio(): LoraRadio {
    return meshtasticRadioFromLoraConfig(this.lora) ?? MESHTASTIC_FALLBACK_RADIO;
  }

  /** Tests inject a fake transport here. */
  transportFactory?: () => Promise<Types.Transport>;

  async connect(timeoutMs = 90_000): Promise<void> {
    let transport: Types.Transport;
    if (this.transportFactory) {
      transport = await this.transportFactory();
    } else if (this.cfg.transport === "tcp") {
      const { TransportNode } = await import("@meshtastic/transport-node");
      transport = await TransportNode.create(this.cfg.host!, this.cfg.port);
    } else {
      const { TransportNodeSerial } = await import("@meshtastic/transport-node-serial");
      transport = await TransportNodeSerial.create(this.cfg.serialPath!, this.cfg.baudRate);
    }
    const device = new MeshDevice(transport);
    this.device = device;
    device.events.onMyNodeInfo.subscribe((info: { myNodeNum?: number }) => {
      if (typeof info.myNodeNum === "number") this.myNodeNum = info.myNodeNum;
    });
    device.events.onDeviceMetadataPacket.subscribe((m: { from?: number; data?: { firmwareVersion?: string } }) => {
      // Only the attached radio's own metadata (from 0 or our own number).
      if (!m.from || m.from === this.myNodeNum) this.firmwareVersion = m.data?.firmwareVersion;
    });
    device.events.onConfigPacket.subscribe((c: { payloadVariant?: { case?: string; value?: unknown } }) => {
      if (c.payloadVariant?.case === "lora") this.lora = c.payloadVariant.value as MeshtasticPeer["lora"];
    });
    device.events.onChannelPacket.subscribe((ch: { index?: number; role?: number; settings?: { name?: string; psk?: Uint8Array } }) => {
      if ((ch.index ?? 0) === 0 && ch.settings) {
        this.primaryChannel = { name: ch.settings.name ?? "", psk: ch.settings.psk ?? new Uint8Array(0) };
      }
    });
    device.events.onNodeInfoPacket.subscribe((n: { num?: number; user?: { publicKey?: Uint8Array; longName?: string; isLicensed?: boolean } }) => {
      if (typeof n.num !== "number") return;
      this.nodes.set(n.num, { num: n.num, publicKey: n.user?.publicKey, longName: n.user?.longName });
      if (n.num === this.myNodeNum) this.isLicensed = n.user?.isLicensed;
    });
    device.events.onTelemetryPacket.subscribe((t: { from?: number; data?: { variant?: { case?: string; value?: { airUtilTx?: number; channelUtilization?: number } } } }) => {
      if (t.from !== this.myNodeNum) return;
      if (t.data?.variant?.case === "deviceMetrics") {
        this.airUtilTx = t.data.variant.value?.airUtilTx;
        this.channelUtil = t.data.variant.value?.channelUtilization;
      }
    });
    device.events.onMeshPacket.subscribe((p: Record<string, unknown>) => this.onMeshPacket(p));
    device.events.onDeviceStatus.subscribe((s: Types.DeviceStatusEnum) => {
      if (s === Types.DeviceStatusEnum.DeviceConfigured) this.configured = true;
    });
    // configure() only settles when its queue entry times out (60 s); the
    // configured status event is the real signal.
    device.configure().catch(() => undefined);
    const deadline = Date.now() + timeoutMs;
    while (!this.configured && Date.now() < deadline) await sleep(250);
    if (!this.configured || this.myNodeNum === undefined) {
      throw new Error("peer radio did not finish its config download");
    }
  }

  private onMeshPacket(p: Record<string, unknown>): void {
    try {
      const variant = p.payloadVariant as { case?: string; value?: { portnum?: number; payload?: Uint8Array; replyId?: number; emoji?: number } } | undefined;
      if (variant?.case !== "decoded" || !variant.value) return;
      const d = variant.value;
      const payload = d.payload ?? new Uint8Array(0);
      const portnum = d.portnum ?? 0;
      this.heard.push({
        from: Number(p.from ?? 0) >>> 0,
        to: Number(p.to ?? 0) >>> 0,
        id: Number(p.id ?? 0) >>> 0,
        at: Date.now(),
        portnum,
        text: portnum === PORT_TEXT_MESSAGE_APP ? Buffer.from(payload).toString("utf8") : undefined,
        payload,
        replyId: d.replyId ?? 0,
        emoji: d.emoji ?? 0,
        pkiEncrypted: p.pkiEncrypted === true,
        hopStart: Number(p.hopStart ?? 0),
        hopLimit: Number(p.hopLimit ?? 0),
        channel: Number(p.channel ?? 0),
      });
      if (this.heard.length > 5_000) this.heard.splice(0, 1_000);
    } catch {
      // A malformed frame is ignored; the harness only reads what it can decode.
    }
  }

  /** Text DMs from `from` to us, heard after `since`. */
  textsFrom(from: number, since: number): HeardPacket[] {
    return this.heard.filter((h) => h.from === from && h.to === this.myNodeNum && h.at >= since && h.portnum === PORT_TEXT_MESSAGE_APP);
  }

  airtimeMs(textBytes: number): number {
    return meshtasticPacketMs(textBytes, this.radio);
  }

  /**
   * Send a DM to `to`. The firmware picks PKI when it has the recipient's
   * key (the normal case). Returns the packet id used.
   */
  async sendDm(to: number, text: string, opts: { id?: number; replyId?: number; emoji?: number; what: string }): Promise<number> {
    this.assertDestination(to);
    const payload = new TextEncoder().encode(text);
    const id = opts.id ?? randomPacketId();
    const frame = encodeToRadioPacket({
      to,
      id,
      hopLimit: this.cfg.hopLimit,
      wantAck: false,
      channel: 0,
      decoded: { portnum: PORT_TEXT_MESSAGE_APP, payload, replyId: opts.replyId, emoji: opts.emoji },
    });
    await this.transmit(frame, id, payload.length, opts.what);
    return id;
  }

  /**
   * Send a DM encrypted with the primary channel key instead of PKI: the
   * "weak" DM class (CVE-2025-53627 downgrade shape). Built here, because the
   * firmware would pick PKI on its own.
   */
  async sendChannelKeyDm(to: number, text: string, what: string): Promise<number> {
    this.assertDestination(to);
    if (this.myNodeNum === undefined || !this.primaryChannel) throw new Error("peer not configured");
    const key = expandPsk(this.primaryChannel.psk);
    const name = this.primaryChannel.name || (this.lora?.usePreset === false ? "Custom" : PRESET_CHANNEL_NAMES[this.lora?.modemPreset ?? 0] ?? "");
    const hash = channelHash(name, key);
    const id = randomPacketId();
    const payload = new TextEncoder().encode(text);
    const data = encodeData({ portnum: PORT_TEXT_MESSAGE_APP, payload });
    const encrypted = channelEncrypt(key, id, this.myNodeNum, data);
    const frame = encodeToRadioPacket({ to, id, hopLimit: this.cfg.hopLimit, wantAck: false, channel: hash, encrypted });
    await this.transmit(frame, id, payload.length, what);
    return id;
  }

  private assertDestination(to: number): void {
    if (this.allowedDestination === undefined || to !== this.allowedDestination) {
      throw new SafetyStop(`refusing to send to !${(to >>> 0).toString(16).padStart(8, "0")}: the peer only sends DMs to the gateway radio`);
    }
  }

  private async transmit(frame: Uint8Array, id: number, textBytes: number, what: string): Promise<void> {
    if (!this.device) throw new Error("peer not connected");
    if (this.isLicensed) {
      throw new SafetyStop("peer radio is in licensed (ham) mode: it cannot send encrypted DMs; turn ham mode off on the test peer");
    }
    // Charge before the radio sees the frame; throws SafetyStop over the cap.
    this.guard.charge(this.airtimeMs(textBytes), what);
    const sent = this.device.sendRaw(frame, id);
    // want_ack is false, so the library waits for an ACK that never comes and
    // rejects after 60 s. Only an early local NAK (refused by our own radio)
    // matters here; the late timeout is swallowed.
    sent.catch(() => undefined);
    const early = await Promise.race([
      sent.then(() => "ok" as const, (err: unknown) => err),
      sleep(4_000).then(() => "pending" as const),
    ]);
    if (early !== "ok" && early !== "pending") {
      const e = early as { error?: number; message?: string };
      throw new Error(`peer radio refused the frame (${e.message ?? `routing error ${e.error ?? "?"}`})`);
    }
    this.log(`peer TX ${what}: packet ${id}, ${textBytes} B text, ~${(this.airtimeMs(textBytes) / 1000).toFixed(2)} s on air`);
  }

  async disconnect(): Promise<void> {
    const d = this.device;
    this.device = undefined;
    if (!d) return;
    await Promise.race([d.disconnect().catch(() => undefined), sleep(5_000)]);
  }
}
