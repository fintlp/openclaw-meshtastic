import { MeshDevice, Types } from "@meshtastic/core";
import { setAccountRadio, setNodeAirtime } from "./airtime.js";
import { recordPresetName } from "./channel-info.js";
import { installDeviceQueueGuard } from "./device-queue-guard.js";
import { meshtasticPresetName, meshtasticRadioFromLoraConfig } from "./lora-radio.js";
import { installStreamFraming } from "./stream-framing.js";
import { TransportHTTP } from "@meshtastic/transport-http";
import type { MeshtasticTransport } from "./transport.js";

export type MeshtasticDeviceHandle = {
  accountId: string;
  device: MeshDevice;
  myNodeNum: number | null;
  /**
   * Firmware version the attached radio reports in DeviceMetadata (e.g.
   * "2.7.15.567b8ea"), or null until it arrives. The DM send path refuses on
   * radios before 2.5, which ignore the pki_encrypted request (issue #91).
   */
  firmwareVersion?: string | null;
  /** True while the transport reports DeviceConnected or DeviceConfigured. */
  connected?: boolean;
  /** Callbacks waiting for the first firmware version (waitForGatewayFirmwareVersion). */
  firmwareWaiters?: Set<() => void>;
  /**
   * Ask the radio for its configuration. Resolves when the radio reports the
   * config complete (configCompleteId), when the library's own 60 s queue
   * timeout passes (the wantConfigId request is never acknowledged), or
   * resolves early when `signal` aborts, so a gateway stop is not held up.
   * Rejects when the connection drops before that.
   */
  configure: (signal?: AbortSignal) => Promise<void>;
};

const devices = new Map<string, MeshtasticDeviceHandle>();

type MeshtasticHttpTransportInternals = {
  url: string;
  closingByUser?: boolean;
  inflightReadController?: AbortController;
  fromDeviceController?: {
    enqueue: (output: { type: "packet"; data: Uint8Array }) => void;
  };
  emitStatus?: (next: Types.DeviceStatusEnum, reason?: string) => void;
};

/**
 * True for the attached radio's own DeviceMetadata (FromRadio.metadata),
 * which @meshtastic/core 2.6.7 dispatches with from = 0. Remote admin
 * metadata responses carry the sender's node number.
 */
export function isLocalDeviceMetadata(meta: { from?: unknown } | null | undefined): boolean {
  return meta?.from === 0;
}

export function buildMeshtasticTransportAddress(host: string, port: number): string {
  return `${host}:${port}`;
}

function toMeshtasticHttpTransportInternals(
  transport: Awaited<ReturnType<typeof TransportHTTP.create>>,
): MeshtasticHttpTransportInternals & { readFromRadio?: () => Promise<void> } {
  return transport as unknown as MeshtasticHttpTransportInternals & {
    readFromRadio?: () => Promise<void>;
  };
}

/**
 * Largest /api/v1/fromradio reply the HTTP transport accepts, in bytes. A
 * reply holds one FromRadio message of at most 512 bytes, so a real node stays
 * far below this. The limit only exists so
 * that a faulty or hostile host at the configured address cannot fill the
 * gateway's memory with one endless reply.
 */
export const MAX_FROMRADIO_RESPONSE_BYTES = 1024 * 1024;

/**
 * Read a fromradio reply body with a hard size limit. Refuses early when the
 * Content-Length header already says too much, otherwise reads in chunks and
 * stops as soon as the limit is passed, so at most maxBytes plus one chunk is
 * ever held in memory. Throws on an oversized reply; the transport's poll
 * loop treats that as a read error.
 */
export async function readFromRadioBody(
  response: Response,
  maxBytes: number = MAX_FROMRADIO_RESPONSE_BYTES,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`fromradio reply too large (${declared} bytes, limit ${maxBytes})`);
  }
  if (!response.body) {
    return new Uint8Array(0);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`fromradio reply too large (over ${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (chunks.length === 1) {
    return chunks[0]!;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Replace the library's fromradio poll with one that reads every reply with a
 * size limit. Each request asks for a single message (?all=false), and one
 * poll repeats it until the node has nothing left.
 *
 * Never ask for ?all=true here: the firmware then writes all waiting
 * FromRadio messages back to back, without lengths between them. Protobuf
 * reads such a reply as ONE message in which later fields overwrite or merge
 * into earlier ones, so all but the last message are lost and the last one
 * can carry fields of another sender's packet. The web server of Linux
 * meshtasticd ignores the parameter and always sends one message, so the loop
 * is needed there too.
 *
 * The library constructor starts its own first poll synchronously; that read
 * is aborted here before its request goes out (only microtasks run between
 * the constructor and this call), so the library's unlimited arrayBuffer()
 * read never completes and the node hands out no message to it. The library
 * reports the aborted read as a disconnect, which is dropped: the monitor
 * would take it for a lost link and end the channel right after the connect.
 */
export function installHttpTransportReader(
  transport: Awaited<ReturnType<typeof TransportHTTP.create>>,
): void {
  const http = toMeshtasticHttpTransportInternals(transport);
  if (!http.url || typeof http.readFromRadio !== "function") {
    return;
  }

  const emitStatus = http.emitStatus?.bind(http);
  let ownReadStarted = false;
  http.emitStatus = (next, reason) => {
    if (!ownReadStarted && (reason === "read-timeout" || reason === "read-error")) {
      return;
    }
    emitStatus?.(next, reason);
  };
  http.inflightReadController?.abort();
  http.readFromRadio = async () => {
    ownReadStarted = true;
    // disconnect() can run between two requests, when no read is in flight
    // that it could abort.
    while (!http.closingByUser) {
      const inflight = new AbortController();
      http.inflightReadController = inflight;
      const signal = AbortSignal.any([inflight.signal, AbortSignal.timeout(7_000)]);
      try {
        const response = await fetch(`${http.url}/api/v1/fromradio?all=false`, {
          method: "GET",
          headers: { Accept: "application/x-protobuf" },
          signal,
        });
        if (!response.ok) {
          throw new Error(`fromradio ${response.status} ${response.statusText}`);
        }
        emitStatus?.(Types.DeviceStatusEnum.DeviceConnected);
        const data = await readFromRadioBody(response);
        if (data.byteLength === 0) {
          return;
        }
        http.fromDeviceController?.enqueue({ type: "packet", data });
      } finally {
        http.inflightReadController = undefined;
      }
    }
  };
}

export async function createMeshtasticTransport(params: {
  transport: MeshtasticTransport;
  host: string;
  port: number;
  tls: boolean;
  serialPath: string;
  baudRate: number;
}): Promise<Types.Transport> {
  switch (params.transport) {
    case "tcp": {
      const { TransportNode } = await import("@meshtastic/transport-node");
      const tcpTransport = await TransportNode.create(params.host, params.port);
      installStreamFraming(tcpTransport);
      return tcpTransport;
    }
    case "serial": {
      if (!params.serialPath) {
        throw new Error("Meshtastic serial transport requires serialPath");
      }
      const { TransportNodeSerial } = await import("@meshtastic/transport-node-serial");
      const serialTransport = await TransportNodeSerial.create(params.serialPath, params.baudRate);
      installStreamFraming(serialTransport);
      return serialTransport;
    }
    default: {
      const address = buildMeshtasticTransportAddress(params.host, params.port);
      const httpTransport = await TransportHTTP.create(address, params.tls);
      installHttpTransportReader(httpTransport);
      return httpTransport;
    }
  }
}

function notifyFirmwareWaiters(handle: MeshtasticDeviceHandle): void {
  const waiters = handle.firmwareWaiters;
  if (!waiters) {
    return;
  }
  handle.firmwareWaiters = undefined;
  for (const resolve of waiters) {
    resolve();
  }
}

/**
 * Resolves once the attached radio has reported a firmware version, or when
 * timeoutMs passes. Never rejects; the caller decides what an unknown
 * version means (the DM send path refuses). Right after a (re)connect the
 * version can still be on its way in the config download, hence the wait.
 */
export async function waitForGatewayFirmwareVersion(
  handle: Pick<MeshtasticDeviceHandle, "firmwareVersion" | "firmwareWaiters">,
  timeoutMs: number,
): Promise<void> {
  if (handle.firmwareVersion || timeoutMs <= 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    const waiters = (handle.firmwareWaiters ??= new Set());
    const done = () => {
      clearTimeout(timer);
      waiters.delete(done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    waiters.add(done);
  });
}

/**
 * The library's configure() sends wantConfigId and then waits for an ACK that
 * the radio never sends for this request, so it only resolves after its 60 s
 * queue timeout. The radio signals the real end of the config dump with
 * configCompleteId (status DeviceConfigured). Finish on whichever comes
 * first, or on abort. A connection that drops meanwhile rejects at once: the
 * cleanup empties the library's queue, and then its own promise never settles.
 * A rejection of configure() still fails the connect
 * while it is the first outcome; later rejections are swallowed so they can
 * never surface as an unhandled rejection in the gateway.
 */
async function waitForConfigure(device: MeshDevice, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return;
  }
  const request = device.configure();
  request.catch(() => undefined);
  let unsubscribe: (() => void) | undefined;
  let onAbort: (() => void) | undefined;
  const configured = new Promise<void>((resolve, reject) => {
    const sub = (device.events.onDeviceStatus as {
      subscribe: (fn: (status: unknown) => void) => unknown;
    }).subscribe((status: unknown) => {
      if (status === Types.DeviceStatusEnum.DeviceConfigured) {
        resolve();
      } else if (status === Types.DeviceStatusEnum.DeviceDisconnected) {
        reject(new Error("Meshtastic device disconnected during configuration"));
      }
    });
    if (typeof sub === "function") {
      unsubscribe = sub as () => void;
    }
  });
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([request.then(() => undefined), configured, aborted]);
  } finally {
    unsubscribe?.();
    if (onAbort) {
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

export async function connectMeshtasticDevice(params: {
  accountId: string;
  transport: MeshtasticTransport;
  host: string;
  port: number;
  tls: boolean;
  serialPath: string;
  baudRate: number;
  autoConfigure?: boolean;
}): Promise<MeshtasticDeviceHandle> {
  const existing = devices.get(params.accountId);
  if (existing) {
    await disconnectMeshtasticDevice(params.accountId);
  }

  const transport = await createMeshtasticTransport(params);
  const device = new MeshDevice(transport);
  installDeviceQueueGuard(device);
  const handle: MeshtasticDeviceHandle = {
    accountId: params.accountId,
    device,
    myNodeNum: null,
    firmwareVersion: null,
    configure: async (signal?: AbortSignal) => {
      if (params.transport === "http") {
        // HTTP transport starts receiving immediately; configure() waits up to ~60s for
        // routing ACKs that often never arrive over HTTP, which blocks inbound subscribe.
        void device.configure().catch(() => undefined);
      } else if (handle.connected === false && !signal?.aborted) {
        throw new Error("Meshtastic device disconnected before configuration");
      } else {
        await waitForConfigure(device, signal);
      }
      if (signal?.aborted) {
        return;
      }
      device.setHeartbeatInterval(30_000);
    },
  };

  device.events.onDeviceStatus.subscribe((status: Types.DeviceStatusEnum) => {
    if (
      status === Types.DeviceStatusEnum.DeviceConnected ||
      status === Types.DeviceStatusEnum.DeviceConfigured
    ) {
      handle.connected = true;
    } else if (status === Types.DeviceStatusEnum.DeviceDisconnected) {
      handle.connected = false;
    }
  });

  device.events.onMyNodeInfo.subscribe((info: { myNodeNum?: number }) => {
    if (typeof info.myNodeNum === "number") {
      handle.myNodeNum = info.myNodeNum;
    }
  });

  // Only the attached radio's own metadata counts. @meshtastic/core fires
  // this event for the local FromRadio.metadata with from = 0, and ALSO for
  // ADMIN_APP getDeviceMetadataResponse packets from remote nodes with
  // from = the sender; a node in range must not be able to set our version.
  // Optional on the event surface: a library build without the event leaves
  // the version unknown, which the send path treats as "not known to be old".
  const metadataEvent = (device.events as unknown as Record<string, unknown>)
    .onDeviceMetadataPacket as
    | {
        subscribe?: (
          fn: (meta: { from?: unknown; data?: { firmwareVersion?: unknown } }) => void,
        ) => unknown;
      }
    | undefined;
  metadataEvent?.subscribe?.((meta) => {
    if (!isLocalDeviceMetadata(meta)) {
      return;
    }
    const version = meta.data?.firmwareVersion;
    if (typeof version === "string" && version.trim()) {
      const isFirst = !handle.firmwareVersion;
      handle.firmwareVersion = version.trim();
      if (isFirst) {
        // One info line per connection, so the log shows which version the
        // DM firmware gate works with.
        console.log(
          `[${params.accountId}] meshtastic: gateway radio firmware ${handle.firmwareVersion}`,
        );
      }
      notifyFirmwareWaiters(handle);
    }
  });

  // LoRa settings for airtime accounting and the name of an unnamed primary
  // channel. Optional chaining: older cores and
  // test doubles may not expose the event. Never throws (gateway rule).
  device.events.onConfigPacket?.subscribe((config: { payloadVariant?: { case?: string; value?: unknown } }) => {
    try {
      if (config?.payloadVariant?.case === "lora") {
        const lora = config.payloadVariant.value as Parameters<typeof meshtasticRadioFromLoraConfig>[0];
        setAccountRadio(params.accountId, meshtasticRadioFromLoraConfig(lora));
        recordPresetName(params.accountId, meshtasticPresetName(lora));
      }
    } catch {
      // Keep the last known (or fallback) radio settings.
    }
  });

  let uptimeLogged = false;
  // The node's own airtime measurements. With a client connected the firmware
  // sends its own device metrics to the client about once a minute
  // (DeviceTelemetryModule, phone-only), plus LocalStats every 15 minutes.
  // Only packets from this node count. Never throws (gateway rule).
  device.events.onTelemetryPacket?.subscribe(
    (packet: { from?: number; data?: { variant?: { case?: string; value?: unknown } } }) => {
      try {
        if (handle.myNodeNum === null || packet?.from !== handle.myNodeNum) {
          return;
        }
        const variant = packet.data?.variant;
        if (variant?.case !== "deviceMetrics" && variant?.case !== "localStats") {
          return;
        }
        const value = variant.value as
          | { airUtilTx?: number; channelUtilization?: number; uptimeSeconds?: number }
          | undefined;
        // One line per connection with the radio's uptime, so a log shows
        // whether the radio rebooted while the link was down.
        if (!uptimeLogged && typeof value?.uptimeSeconds === "number" && value.uptimeSeconds > 0) {
          uptimeLogged = true;
          console.log(
            `[${params.accountId}] meshtastic: gateway radio uptime ${Math.round(value.uptimeSeconds)} s`,
          );
        }
        setNodeAirtime(params.accountId, {
          at: Date.now(),
          txPercent: value?.airUtilTx,
          channelPercent: value?.channelUtilization,
        });
      } catch {
        // Keep the last measurement.
      }
    },
  );

  devices.set(params.accountId, handle);

  if (params.autoConfigure !== false) {
    try {
      await handle.configure();
    } catch (error) {
      // Do not leave a half-open handle registered: it would hold the node's
      // single API client slot and be picked up by the next send.
      if (devices.get(params.accountId) === handle) {
        await disconnectMeshtasticDevice(params.accountId);
      }
      throw error;
    }
  }

  return handle;
}

const DISCONNECT_TIMEOUT_MS = 5_000;

type ClosableTransport = {
  socket?: { destroy?: () => void };
  disconnect?: () => Promise<void>;
};

/** Best effort, never throws: destroy the TCP socket and end the transport. */
export function forceCloseTransport(device: MeshDevice): void {
  const transport = (device as unknown as { transport?: ClosableTransport }).transport;
  if (!transport) {
    return;
  }
  try {
    transport.socket?.destroy?.();
  } catch {
    // Already gone.
  }
  try {
    void transport.disconnect?.().catch(() => undefined);
  } catch {
    // Already gone.
  }
}

/**
 * Ends the account's connection. With `expected`, only when that handle is
 * still the account's current one: a late cleanup of an older connection must
 * never end a newer, healthy one.
 */
export async function disconnectMeshtasticDevice(
  accountId: string,
  expected?: MeshtasticDeviceHandle,
): Promise<void> {
  const handle = devices.get(accountId);
  if (!handle || (expected !== undefined && handle !== expected)) {
    return;
  }
  // Remove from map immediately so reconnect attempts don't deadlock on
  // the stale handle.
  devices.delete(accountId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      handle.device.disconnect(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`disconnect timeout (${DISCONNECT_TIMEOUT_MS}ms)`)),
          DISCONNECT_TIMEOUT_MS,
        );
      }),
    ]);
  } catch (error) {
    // Swallow all errors – the handle is already removed from the map and
    // the underlying socket is almost certainly dead at this point.
    // Previously only "Invalid state" was caught, but timeout and stream
    // errors on already-destroyed sockets are equally benign.
    if (!(error instanceof Error) || !error.message.includes("Invalid state")) {
      // Non-fatal: device already gone from map.
    }
    // The library's disconnect() first waits for the outgoing stream to
    // close, which can hang on a link that went silent; it then never gets
    // to destroy the socket. Close the transport directly so no stale
    // connection keeps the node's single client slot.
    forceCloseTransport(handle.device);
  } finally {
    clearTimeout(timer);
  }
}

export function getMeshtasticDevice(accountId: string): MeshtasticDeviceHandle | undefined {
  return devices.get(accountId);
}

/** Meshtastic channel indices for sendText — @meshtastic/core v2.6+ no longer exports ChannelNumber. */
export const MeshtasticChannel = {
  Primary: 0,
  Channel1: 1,
  Channel2: 2,
  Channel3: 3,
  Channel4: 4,
  Channel5: 5,
  Channel6: 6,
  Admin: 7,
} as const;

export type MeshtasticChannelIndex = (typeof MeshtasticChannel)[keyof typeof MeshtasticChannel];

export function resolveChannelNumber(channelIndex: number): MeshtasticChannelIndex {
  if (channelIndex >= 0 && channelIndex <= 7) {
    return channelIndex as MeshtasticChannelIndex;
  }
  return MeshtasticChannel.Primary;
}
