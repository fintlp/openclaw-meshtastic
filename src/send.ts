import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";
import { Mesh } from "@meshtastic/protobufs";
import { recordSentPacket } from "./tapback.js";
import { meshtasticKeyFingerprint } from "./node-book.js";
import {
  encodePkiDmToRadio,
  generatePkiDmPacketId,
  isFirmwareWithoutPki,
  parseFirmwareMajorMinor,
  resolveDmRecipientKey,
  type DmRecipientKey,
} from "./pki-dm.js";
import { resolveMeshtasticAccount } from "./accounts.js";
import {
  connectMeshtasticDevice,
  getMeshtasticDevice,
  resolveChannelNumber,
  waitForGatewayFirmwareVersion,
  type MeshtasticDeviceHandle,
} from "./device-client.js";
import { rememberOutboundEcho } from "./echo-dedupe.js";
import {
  formatMeshtasticNodeId,
  isMeshtasticGroupTarget,
  isReservedMeshtasticBroadcastTarget,
  isValidMeshtasticNodeNum,
  MESHTASTIC_BROADCAST_NODE_NUM,
  normalizeMeshtasticMessagingTarget,
  parseMeshtasticChannelIndex,
  parseMeshtasticNodeNum,
} from "./normalize.js";
import { getMeshtasticRuntime } from "./runtime.js";
import { assertAirtimeBudget } from "./airtime.js";
import { effectiveSendRateLimitConfig, resolveAccountAirtime } from "./airtime-limits.js";
import { meshtasticPacketMs } from "./lora-radio.js";
import { resolveChunkLimitBytes } from "./chunk-limit.js";
import { assertSendRateLimit } from "./rate-limit.js";
import {
  enforceMeshtasticSessionSendRateLimit,
  resolveSessionSendRateLimitConfig,
} from "./session-rate-limit.js";
import { sendPacedText } from "./text-pacing.js";
import type { CoreConfig, MeshtasticAccountConfig } from "./types.js";

type SendMeshtasticOptions = {
  cfg: CoreConfig;
  accountId?: string;
  /** Trusted producing session supplied by the host/delivery path (2026.11.3+). */
  sessionKey?: string;
  replyTo?: string;
  target?: string;
  deviceHandle?: MeshtasticDeviceHandle;
  ackWaitMs?: number;
  /** How long a DM waits for the gateway radio's firmware version (tests). */
  firmwareWaitMs?: number;
};

type SendMeshtasticResult = {
  messageId: string;
  target: string;
  receipt: MessageReceipt;
};

/** Default chunk size in UTF-8 BYTES (was: code points before issue #17). */
const DEFAULT_SEND_ACK_WAIT_MS = 5_000;

type MeshtasticQueueSnapshotItem = {
  id: number;
  added?: Date;
};

type MeshtasticSendDevice = MeshtasticDeviceHandle["device"] & {
  queue?: {
    getState?: () => MeshtasticQueueSnapshotItem[];
  };
};

/**
 * Outbound log line — mirrors formatInboundLogLine in monitor.ts: target +
 * char count, never the message body (privacy parity with the inbound
 * line, issue #24). The count is of the TRIMMED text: chunkUtf8 trims
 * before chunking and inbound trims before counting, so the logged count
 * matches what actually airs.
 */
export function formatOutboundLogLine(params: {
  accountId: string;
  target: string;
  messageId: string;
  text: string;
  isGroup: boolean;
}): string {
  const kind = params.isGroup ? "group" : "dm";
  return `[${params.accountId}] outbound ${kind} to ${params.target} id=${params.messageId} (${params.text.trim().length} chars)`;
}

/**
 * Partial-send sibling of formatOutboundLogLine: a chunk send failed after
 * earlier chunks of the same message already aired. Airtime was used, so
 * the operator gets one audit line — target, kind, and how many of how many
 * chunks aired; never the body, no messageId (the send did not complete).
 */
export function formatOutboundPartialLogLine(params: {
  accountId: string;
  target: string;
  isGroup: boolean;
  airedChunks: number;
  totalChunks: number;
}): string {
  const kind = params.isGroup ? "group" : "dm";
  return `[${params.accountId}] outbound ${kind} to ${params.target} PARTIAL (${params.airedChunks}/${params.totalChunks} chunks aired before failure)`;
}

function recordMeshtasticOutboundActivity(accountId: string): void {
  try {
    getMeshtasticRuntime().channel.activity.record({
      channel: "meshtastic",
      accountId,
      direction: "outbound",
    });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "Meshtastic runtime not initialized") {
      throw error;
    }
  }
}

// --- Outbound text chunking (issue #17) -------------------------------------
//
// The radio limit is in BYTES: the Data payload is at most 233 bytes
// (DATA_PAYLOAD_LEN) and encrypted DMs lose another 12
// (MESHTASTIC_PKC_OVERHEAD), so 221. The firmware refuses oversized packets
// with Routing_Error.TOO_LARGE instead of truncating them, so every chunk
// must fit the byte cap — the old code-point split let non-ASCII replies
// produce packets the radio refused, silently dropping parts of the reply.

const encoder = new TextEncoder();
const utf8Bytes = (s: string): number => encoder.encode(s).length;

export { MESHTASTIC_TEXT_PAYLOAD_LIMIT, resolveChunkLimitBytes } from "./chunk-limit.js";

let cachedGraphemeSegmenter: Intl.Segmenter | undefined;
let segmenterFallbackWarned = false;

/**
 * Grapheme cluster segmenter, or undefined when the runtime has no
 * Intl.Segmenter — then the hard split falls back to code points (logged
 * once) instead of crashing. Availability is re-checked per call so tests
 * can stub it.
 */
function getGraphemeSegmenter(): Intl.Segmenter | undefined {
  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {
    if (!segmenterFallbackWarned) {
      segmenterFallbackWarned = true;
      console.warn(
        "[meshtastic] Intl.Segmenter unavailable — chunk hard splits fall back to code points",
      );
    }
    return undefined;
  }
  cachedGraphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return cachedGraphemeSegmenter;
}

/**
 * Chunk outbound text to a UTF-8 BYTE budget: whitespace boundaries
 * preferred, hard splits only at grapheme cluster boundaries (never inside a
 * combined character); a single grapheme larger than the limit falls back to
 * code points. Validated against the shared Unicode corpus for every limit
 * 40..221: no chunk over the limit, no content lost, no broken grapheme.
 */
export function chunkUtf8(text: string, limit: number): string[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  if (utf8Bytes(trimmed) <= limit) {
    return [trimmed];
  }
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  const push = () => {
    const part = current.trim();
    if (part) {
      chunks.push(part);
    }
    current = "";
    currentBytes = 0;
  };
  const add = (unit: string, unitBytes: number) => {
    if (currentBytes > 0 && currentBytes + unitBytes > limit) {
      push();
    }
    current += unit;
    currentBytes += unitBytes;
  };
  const segmenter = getGraphemeSegmenter();
  for (const piece of trimmed.split(/(\s+)/)) {
    const pieceBytes = utf8Bytes(piece);
    if (pieceBytes <= limit) {
      add(piece, pieceBytes);
      continue;
    }
    if (segmenter) {
      for (const { segment } of segmenter.segment(piece)) {
        const segmentBytes = utf8Bytes(segment);
        if (segmentBytes <= limit) {
          add(segment, segmentBytes);
        } else {
          for (const codePoint of segment) {
            add(codePoint, utf8Bytes(codePoint));
          }
        }
      }
    } else {
      for (const codePoint of piece) {
        add(codePoint, utf8Bytes(codePoint));
      }
    }
  }
  push();
  return chunks;
}

function resolveTarget(to: string, opts?: SendMeshtasticOptions): string {
  const fromArg = normalizeMeshtasticMessagingTarget(to);
  if (fromArg) {
    return fromArg;
  }
  const fromOpt = normalizeMeshtasticMessagingTarget(opts?.target ?? "");
  if (fromOpt) {
    return fromOpt;
  }
  throw new Error(`Invalid Meshtastic target: ${to}`);
}

function resolveLatestQueuedPacketId(device: MeshtasticSendDevice): number | undefined {
  const state = device.queue?.getState?.();
  if (!state?.length) {
    return undefined;
  }
  return state.reduce((latest, item) => {
    const latestAt = latest.added?.getTime?.() ?? 0;
    const itemAt = item.added?.getTime?.() ?? 0;
    return itemAt >= latestAt ? item : latest;
  }).id;
}

function generateFallbackTimestampId(): number {
  // Keep ids positive and reasonably unique even when HTTP bridges never return ACK ids.
  return Date.now();
}

function parseReplyPacketId(replyTo?: string): number | undefined {
  if (!replyTo || !/^\d+$/.test(replyTo)) {
    return undefined;
  }
  const parsed = Number.parseInt(replyTo, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

// @meshtastic/core rejects a queued packet with a plain {id, error} object —
// never an Error — so a routing refusal (e.g. Routing_Error.TOO_LARGE for an
// oversized part) would escape upstream as an opaque object. Convert it into
// a named, visible failure instead (issue #17). Names come from the official
// Routing.Error enum in @meshtastic/protobufs (2.8.x), so codes added by newer
// firmware get their names with a protobufs update (issue #91).
export const ROUTING_ERROR_NAMES: Record<number, string> = Object.fromEntries(
  Object.entries(Mesh.Routing_Error)
    .filter((entry): entry is [string, number] => typeof entry[1] === "number")
    .map(([name, code]) => [code, name]),
);

/** Routing errors that mean "this DM could not be PKI-encrypted" (#91). */
const PKI_REFUSAL_CODES = new Set<number>([
  Mesh.Routing_Error.PKI_FAILED,
  Mesh.Routing_Error.PKI_UNKNOWN_PUBKEY,
  Mesh.Routing_Error.PKI_SEND_FAIL_PUBLIC_KEY,
]);

type DmSendContext = {
  accountId: string;
  nodeNum: number;
  recipientKey: DmRecipientKey;
};

function describeRecipientKey(key: DmRecipientKey): string {
  if (!key.publicKey) {
    return "no key known to the plugin";
  }
  return `${key.source} key fp=${meshtasticKeyFingerprint(key.publicKey)}`;
}

/**
 * Log line for a DM the radio refused to PKI-encrypt. Target and key
 * fingerprint only, never the body or the full key.
 */
export function formatPkiRefusalLogLine(params: {
  accountId: string;
  target: string;
  errorName: string;
  recipientKey: DmRecipientKey;
}): string {
  return (
    `[${params.accountId}] meshtastic DM to ${params.target} refused by the radio: ` +
    `Routing_Error.${params.errorName} (${describeRecipientKey(params.recipientKey)}); ` +
    "nothing was sent under the channel key"
  );
}

function describeRoutingError(error: unknown, dm?: DmSendContext): Error {
  if (error && typeof error === "object" && "error" in error) {
    const routing = error as { id?: unknown; error?: unknown };
    const code = typeof routing.error === "number" ? routing.error : -1;
    const name = ROUTING_ERROR_NAMES[code] ?? "code " + String(code);
    if (dm && PKI_REFUSAL_CODES.has(code)) {
      const target = formatMeshtasticNodeId(dm.nodeNum);
      console.warn(
        formatPkiRefusalLogLine({
          accountId: dm.accountId,
          target,
          errorName: name,
          recipientKey: dm.recipientKey,
        }),
      );
      const reason = dm.recipientKey.publicKey
        ? `the radio has no key for ${target} or its key differs from the bound ${dm.recipientKey.source} key`
        : `the radio has no public key for ${target}`;
      return new Error(
        "Meshtastic DM not sent: the radio refused to encrypt it end to end (Routing_Error." +
          name +
          ", packet " +
          String(routing.id ?? "?") +
          "): " +
          reason +
          ". DMs are never sent under the shared channel key. The node must be on firmware 2.5 or newer " +
          "and its NodeInfo must have reached the gateway radio; after a confirmed key change, re-pin it " +
          "(channels.meshtastic.pkiRepin).",
      );
    }
    return new Error(
      "Meshtastic send refused by the radio: Routing_Error." +
        name +
        " (packet " +
        String(routing.id ?? "?") +
        ") — the part was not sent",
      { cause: error },
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

async function waitForMeshtasticSend(params: {
  send: Promise<number>;
  device: MeshtasticSendDevice;
  timeoutMs?: number;
  dm?: DmSendContext;
  /** Known id of this packet (DM path): returned on ACK timeout instead of the newest queued id. */
  packetId?: number;
}): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queuedPacketId = params.packetId ?? resolveLatestQueuedPacketId(params.device);

  try {
    return await Promise.race([
      params.send.catch((error: unknown) => {
        throw describeRoutingError(error, params.dm);
      }),
      new Promise<number>((resolve) => {
        timer = setTimeout(() => {
          resolve(
            params.packetId ?? resolveLatestQueuedPacketId(params.device) ?? queuedPacketId ?? 0,
          );
        }, params.timeoutMs ?? DEFAULT_SEND_ACK_WAIT_MS);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    params.send.catch(() => undefined);
  }
}

/** Exported for tests; production callers go through sendMessageMeshtastic. */
export async function sendTextWithoutBlockingForAck(params: {
  handle: MeshtasticDeviceHandle;
  text: string;
  destination: number | "broadcast";
  channel?: ReturnType<typeof resolveChannelNumber>;
  replyId?: number;
  ackWaitMs?: number;
  /**
   * Key binding for a DM (issue #91). Resolved once per message by
   * sendMessageMeshtastic; when absent, the keybook is read here.
   */
  recipientKey?: DmRecipientKey;
}): Promise<number> {
  // Last-exit guard: a numeric destination must be a valid node number.
  // @meshtastic/core writes the destination verbatim into the 32-bit
  // MeshPacket.to field, so out-of-range values silently wrap (0x1FFFFFFFF
  // becomes the broadcast address). "broadcast" is the channel-scoped form
  // and stays gated upstream by groupTransmit.
  if (typeof params.destination === "number" && !isValidMeshtasticNodeNum(params.destination)) {
    throw new Error(
      `Meshtastic send refused at the device exit: destination ${params.destination} is not a valid node number (1-4294967294).`,
    );
  }
  if (typeof params.destination === "number") {
    return await sendPkiDmPart({ ...params, destination: params.destination });
  }
  rememberOutboundEcho(params.text);
  const packetId = await sendPacedText(params.handle.device, () =>
    waitForMeshtasticSend({
      send: params.handle.device.sendText(
        params.text,
        params.destination,
        true,
        params.channel,
        params.replyId,
      ),
      device: params.handle.device as MeshtasticSendDevice,
      timeoutMs: params.ackWaitMs,
    }),
  );
  recordSentPacket(params.handle.accountId, packetId);
  return packetId;
}

/**
 * How long a DM waits for the gateway radio to report its firmware version
 * before it is refused. TCP and serial deliver it in the config download at
 * connect; HTTP configures in the background, so a DM right after a
 * (re)connect can arrive first.
 */
export const GATEWAY_FIRMWARE_WAIT_MS = 15_000;

/**
 * Radios before 2.5 drop the unknown pki_encrypted field and would encrypt
 * with the channel key: refuse rather than send. The check fails closed: a
 * missing or unparseable version is refused as well, because nothing then
 * shows that the radio honours the PKI request.
 */
export function assertGatewayFirmwareSendsPkiDms(
  handle: Pick<MeshtasticDeviceHandle, "accountId" | "firmwareVersion">,
  nodeNum: number,
): void {
  const version = handle.firmwareVersion;
  if (isFirmwareWithoutPki(version)) {
    console.warn(
      `[${handle.accountId}] meshtastic DM to ${formatMeshtasticNodeId(nodeNum)} refused: ` +
        `gateway radio firmware ${String(version)} has no PKI (2.5 or newer needed); ` +
        "nothing was sent under the channel key",
    );
    throw new Error(
      `Meshtastic DM not sent: the gateway radio runs firmware ${String(version)}, which cannot encrypt DMs end to end (needs 2.5 or newer). ` +
        "DMs are never sent under the shared channel key. Update the radio firmware.",
    );
  }
  if (parseFirmwareMajorMinor(version) === null) {
    console.warn(
      `[${handle.accountId}] meshtastic DM to ${formatMeshtasticNodeId(nodeNum)} refused: ` +
        "gateway radio firmware version unknown" +
        (version ? ` ("${version}")` : "") +
        "; nothing was sent",
    );
    throw new Error(
      "Meshtastic DM not sent: the gateway radio has not reported a usable firmware version" +
        (version ? ` ("${version}")` : "") +
        ", so the plugin cannot confirm that it encrypts DMs end to end (firmware 2.5 or newer). " +
        "DMs are never sent under the shared channel key. Retry once the radio connection is up; if this persists, check the radio firmware.",
    );
  }
}

/**
 * Waits (bounded) for the radio's firmware version, then runs the gate.
 */
async function ensureGatewayFirmwareSendsPkiDms(
  handle: MeshtasticDeviceHandle,
  nodeNum: number,
  waitMs: number,
): Promise<void> {
  if (parseFirmwareMajorMinor(handle.firmwareVersion) === null) {
    await waitForGatewayFirmwareVersion(handle, waitMs);
  }
  assertGatewayFirmwareSendsPkiDms(handle, nodeNum);
}

/**
 * Every DM part goes out as a hand-built MeshPacket with pki_encrypted set
 * and, when one is known, the recipient key bound (issue #91). The radio
 * then refuses (PKI_FAILED / PKI_SEND_FAIL_PUBLIC_KEY) instead of falling
 * back to the channel key, and refuses when its key differs from the bound
 * one. There is no sendText fallback for DMs.
 */
async function sendPkiDmPart(params: {
  handle: MeshtasticDeviceHandle;
  text: string;
  destination: number;
  replyId?: number;
  ackWaitMs?: number;
  recipientKey?: DmRecipientKey;
}): Promise<number> {
  const { handle } = params;
  // Last-exit copy of the gate; sendMessageMeshtastic already ran it before
  // charging any budget when a handle existed.
  assertGatewayFirmwareSendsPkiDms(handle, params.destination);
  const recipientKey =
    params.recipientKey ?? resolveDmRecipientKey(handle.accountId, params.destination);
  rememberOutboundEcho(params.text);
  const packetId = await sendPacedText(handle.device, () => {
    const id = generatePkiDmPacketId();
    const toRadio = encodePkiDmToRadio({
      id,
      to: params.destination,
      from: handle.myNodeNum,
      payload: encoder.encode(params.text),
      replyId: params.replyId,
      publicKey: recipientKey.publicKey,
    });
    return waitForMeshtasticSend({
      send: handle.device.sendRaw(toRadio, id),
      device: handle.device as MeshtasticSendDevice,
      timeoutMs: params.ackWaitMs,
      dm: { accountId: handle.accountId, nodeNum: params.destination, recipientKey },
      packetId: id,
    });
  });
  recordSentPacket(handle.accountId, packetId);
  return packetId;
}

function prefixBytesForChunkCount(count: number): number {
  // Worst-case prefix is "[N/N] "; index <= count, so it is never wider.
  return utf8Bytes(`[${count}/${count}] `);
}

/**
 * Chunk text and prepend "[n/N] " to each chunk when numbering is enabled
 * (port of openclaw-meshcore). The prefix is budgeted inside the byte limit,
 * and a single-chunk message is never prefixed.
 * Exported for tests; production callers go through chunkMeshtasticOutboundText.
 */
export function chunkUtf8WithNumbering(
  text: string,
  limit: number,
  numberingEnabled: boolean,
): string[] {
  let chunks = chunkUtf8(text, limit);
  if (!numberingEnabled || chunks.length <= 1) {
    return chunks;
  }
  // The prefix width depends on the final count. Re-chunk with the reduced
  // limit until the count is stable; the worst-case prefix then fits every
  // chunk. The count only grows, and is bounded by the text length.
  while (true) {
    const count = chunks.length;
    const resized = chunkUtf8(text, Math.max(1, limit - prefixBytesForChunkCount(count)));
    if (resized.length === count) {
      return resized.map((chunk, index) => `[${index + 1}/${count}] ${chunk}`);
    }
    chunks = resized;
  }
}

/** Single source of truth for final outbound packet accounting and the radio send path. */
export function chunkMeshtasticOutboundText(
  text: string,
  config: Pick<MeshtasticAccountConfig, "textChunkLimit" | "chunkNumbering">,
): string[] {
  return chunkUtf8WithNumbering(
    text,
    resolveChunkLimitBytes(config.textChunkLimit),
    config.chunkNumbering === true,
  );
}

export async function sendMessageMeshtastic(
  to: string,
  text: string,
  opts: SendMeshtasticOptions,
): Promise<SendMeshtasticResult> {
  // Same check as the deprecated SDK helper requireRuntimeConfig
  // (openclaw/plugin-sdk/plugin-config-runtime, removal after 2026-12-01).
  if (!opts.cfg) {
    throw new Error(
      "Meshtastic send requires a resolved runtime config. Load and resolve config at the command or gateway boundary, then pass cfg through the runtime path.",
    );
  }
  const cfg: CoreConfig = opts.cfg;
  const account = resolveMeshtasticAccount({
    cfg,
    accountId: opts.accountId,
  });

  if (!account.configured) {
    throw new Error(
      account.transport === "serial"
        ? `Meshtastic is not configured for account "${account.accountId}" (need serialPath in channels.meshtastic).`
        : `Meshtastic is not configured for account "${account.accountId}" (need host in channels.meshtastic).`,
    );
  }

  // Reserved broadcast addresses are refused unconditionally: the reserved
  // broadcast node number reaches every node in range regardless of channel
  // scoping, and no config flag (groupTransmit included) lifts this refusal
  // (LoRa airtime rule). The raw-input check runs first so broadcast aliases
  // like ^all get this clear reason instead of a generic invalid-target error.
  if (
    isReservedMeshtasticBroadcastTarget(to) ||
    isReservedMeshtasticBroadcastTarget(opts?.target ?? "")
  ) {
    throw new Error(
      `Meshtastic broadcast sends are refused: "${to}" resolves to the reserved broadcast address, which reaches every node in range (LoRa airtime rule). ` +
        "Direct node messages always work; channel sends require channels.meshtastic.groupTransmit=true.",
    );
  }
  const target = resolveTarget(to, opts);
  // Defense in depth: the normalized target must never be the reserved
  // broadcast node number either (all accepted forms are already refused
  // above; this pins the invariant at the boundary).
  if (parseMeshtasticNodeNum(target) === MESHTASTIC_BROADCAST_NODE_NUM) {
    throw new Error(
      `Meshtastic broadcast sends are refused: ${target} is the reserved broadcast address, which reaches every node in range (LoRa airtime rule). ` +
        "Direct node messages always work; channel sends require channels.meshtastic.groupTransmit=true.",
    );
  }
  if (isMeshtasticGroupTarget(target) && account.config.groupTransmit !== true) {
    // One log line per refusal (issue #21): the throw alone is silent in
    // host logs when the caller swallows it.
    console.warn(
      `[${account.accountId}] meshtastic group send refused (groupTransmit disabled): ${target} — receive-only (LoRa airtime rule).`,
    );
    throw new Error(
      `Meshtastic group sends are disabled by default: ${target} is receive-only (LoRa airtime rule). ` +
        "Set channels.meshtastic.groupTransmit=true to opt in to group transmission.",
    );
  }
  // DM node numbers are validated before chunking, before both flood guards
  // and before any device connection: a target that can never be sent must
  // not consume session/account budget or open the radio (aligned with the
  // meshcore resolve-before-charge order). Group targets carry no node
  // number; the DM-branch check below stays as the final invariant.
  let recipientKey: DmRecipientKey | undefined;
  if (!isMeshtasticGroupTarget(target)) {
    const nodeNum = parseMeshtasticNodeNum(target);
    if (nodeNum === undefined || !isValidMeshtasticNodeNum(nodeNum)) {
      throw new Error(
        `Invalid Meshtastic node target: ${target} (valid node numbers are 1-4294967294; the reserved broadcast address and out-of-range values are refused — LoRa airtime rule)`,
      );
    }
    // Key binding for the PKI DM (issue #91), resolved once per message and
    // before the flood guards: an unusable key-bound entry refuses here
    // without charging any budget.
    recipientKey = resolveDmRecipientKey(
      account.accountId,
      nodeNum,
      account.config.pkiManuallyVerified,
    );
    // Firmware gate before the flood guards too, when a connection already
    // exists: a DM refused locally for old or unknown firmware costs no budget. A fresh
    // connection is checked at the device exit (sendPkiDmPart).
    const existingHandle = opts.deviceHandle ?? getMeshtasticDevice(account.accountId);
    if (existingHandle) {
      await ensureGatewayFirmwareSendsPkiDms(
        existingHandle,
        nodeNum,
        opts.firmwareWaitMs ?? GATEWAY_FIRMWARE_WAIT_MS,
      );
    }
  }
  const chunks = chunkMeshtasticOutboundText(text, account.config);
  if (chunks.length === 0) {
    throw new Error("Message must be non-empty for Meshtastic sends");
  }

  // Use the normalized target for class accounting, including prefixed aliases.
  enforceMeshtasticSessionSendRateLimit({
    accountId: account.accountId,
    sessionKey: opts.sessionKey,
    kind: isMeshtasticGroupTarget(target) ? "group" : "dm",
    packets: chunks.length,
    bytes: utf8Bytes(text.trim()),
    config: resolveSessionSendRateLimitConfig(
      account.config.sessionSendRateLimit as Record<string, unknown> | undefined,
    ),
  });

  // Flood guards: refuse the whole message (never partially aired) when the
  // account's packet limit or its airtime budget is exhausted. The packet
  // check runs first: a refusal there charges no airtime, and a later airtime
  // refusal only costs packet slots (conservative, never the other way).
  const airtime = resolveAccountAirtime(account.accountId, account.config.airtimeBudget);
  assertSendRateLimit({
    accountId: account.accountId,
    packets: chunks.length,
    config: effectiveSendRateLimitConfig({
      sendRateLimit: account.config.sendRateLimit,
      airtime,
      chunkLimitBytes: resolveChunkLimitBytes(account.config.textChunkLimit),
    }),
    kind: isMeshtasticGroupTarget(target) ? "group" : "dm",
  });
  assertAirtimeBudget({
    accountId: account.accountId,
    packetMs: chunks.map((chunk) => meshtasticPacketMs(utf8Bytes(chunk), airtime.radio)),
    budget: airtime.budget,
    channelLabel: "Meshtastic",
    configPath: "channels.meshtastic.airtimeBudget",
    log: (line) => console.warn(`[${account.accountId}] meshtastic ${line}`),
  });

  const handle =
    opts.deviceHandle ??
    getMeshtasticDevice(account.accountId) ??
    (await connectMeshtasticDevice({
      accountId: account.accountId,
      transport: account.transport,
      host: account.host,
      port: account.port,
      tls: account.tls,
      serialPath: account.serialPath,
      baudRate: account.baudRate,
    }));

  const parsedReplyId = parseReplyPacketId(opts.replyTo);

  let lastPacketId = 0;
  let airedChunks = 0;
  try {
    if (isMeshtasticGroupTarget(target)) {
      const channelIndex = parseMeshtasticChannelIndex(target) ?? 0;
      const channel = resolveChannelNumber(channelIndex);
      for (const chunk of chunks) {
        lastPacketId = await sendTextWithoutBlockingForAck({
          handle,
          text: chunk,
          destination: "broadcast",
          channel,
          replyId: parsedReplyId,
          ackWaitMs: opts.ackWaitMs,
        });
        airedChunks += 1;
      }
    } else {
      const nodeNum = parseMeshtasticNodeNum(target);
      if (nodeNum === undefined || !isValidMeshtasticNodeNum(nodeNum)) {
        throw new Error(
          `Invalid Meshtastic node target: ${target} (valid node numbers are 1-4294967294; the reserved broadcast address and out-of-range values are refused — LoRa airtime rule)`,
        );
      }
      // A connection opened by this send: its version may still be on the
      // way (HTTP configures in the background). Checked before the first part.
      await ensureGatewayFirmwareSendsPkiDms(
        handle,
        nodeNum,
        opts.firmwareWaitMs ?? GATEWAY_FIRMWARE_WAIT_MS,
      );
      for (const chunk of chunks) {
        lastPacketId = await sendTextWithoutBlockingForAck({
          handle,
          text: chunk,
          destination: nodeNum,
          replyId: parsedReplyId,
          ackWaitMs: opts.ackWaitMs,
          recipientKey,
        });
        airedChunks += 1;
      }
    }
  } catch (err) {
    // Airtime was already used when a mid-message chunk fails: leave one
    // INFO audit line before rethrowing (issue #24). Zero-aired failures —
    // first-chunk errors and every refusal above, which throw before the
    // loop — stay log-free.
    if (airedChunks > 0) {
      console.log(
        formatOutboundPartialLogLine({
          accountId: account.accountId,
          target,
          isGroup: isMeshtasticGroupTarget(target),
          airedChunks,
          totalChunks: chunks.length,
        }),
      );
    }
    throw err;
  }

  recordMeshtasticOutboundActivity(account.accountId);

  const messageId =
    lastPacketId > 0 ? String(lastPacketId) : `fallback:${generateFallbackTimestampId()}`;
  // console.log, not logger.info: the plugin child logger's info lines never
  // reach gateway.log (same reason as the inbound line in monitor.ts).
  // Outbound sends are airtime evidence and must be auditable; the message
  // body is never logged (issue #24).
  console.log(
    formatOutboundLogLine({
      accountId: account.accountId,
      target,
      messageId,
      text,
      isGroup: isMeshtasticGroupTarget(target),
    }),
  );
  return {
    messageId,
    target,
    receipt: createMessageReceiptFromOutboundResults({
      results: [
        {
          channel: "meshtastic",
          messageId,
          conversationId: isMeshtasticGroupTarget(target)
            ? target
            : formatMeshtasticNodeId(parseMeshtasticNodeNum(target) ?? 0),
        },
      ],
      kind: "text",
      ...(opts.replyTo ? { replyToId: opts.replyTo } : {}),
    }),
  };
}
