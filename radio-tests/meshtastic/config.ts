/**
 * Harness config (JSON). See radio-tests/meshtastic.config.example.json and
 * radio-tests/RUNBOOK.md. Nothing here is read by the plugin or the gateway.
 */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { expandHome } from "../core/util.js";

const NodeId = z
  .string()
  .regex(/^!?[0-9a-fA-F]{8}$/, "node id like !a1b2c3d4")
  .transform((s) => Number.parseInt(s.replace(/^!/, ""), 16) >>> 0);

export const ConfigSchema = z.object({
  gateway: z.object({
    /** The gateway radio's node id. The peer only ever sends DMs to it. */
    nodeId: NodeId,
    /** Where the gateway's radio listens. Used only to refuse a peer at the same address. */
    host: z.string().min(1),
    port: z.number().int().default(4403),
    accountId: z.string().default("default"),
    logFile: z.string().default("~/.openclaw/logs/gateway.log"),
    stateDir: z.string().default("~/.openclaw/state"),
    launchdLabel: z.string().default("ai.openclaw.gateway"),
    /**
     * The gateway radio's firmware version, such as "2.7.26". Optional; only used to read the weak-DM
     * result. From 2.7.15 on (CVE-2025-53627 fix) the firmware itself rejects a channel-key text DM
     * addressed to the node ("Rejecting legacy DM", outside licensed mode), so it never reaches the plugin.
     */
    firmware: z.string().regex(/^\d+\.\d+\.\d+/).optional(),
  }),
  peer: z.object({
    transport: z.enum(["tcp", "serial"]),
    host: z.string().optional(),
    port: z.number().int().default(4403),
    serialPath: z.string().optional(),
    baudRate: z.number().int().default(115200),
    /** 0 = nodes in range hear the test DM but never relay it. */
    hopLimit: z.number().int().min(0).max(3).default(0),
  }),
  /** Extra addresses and serial paths the harness must never open (other gateway radios). */
  forbidden: z
    .object({ hosts: z.array(z.string()).default([]), serialPaths: z.array(z.string()).default([]) })
    .default({ hosts: [], serialPaths: [] }),
  limits: z
    .object({
      peerTxSecondsPerRun: z.number().positive().max(300).default(60),
      peerTxSecondsPerHour: z.number().positive().max(360).default(120),
      /** Stop when the peer radio reports more than this share of TX airtime. */
      maxPeerAirUtilTxPercent: z.number().positive().max(10).default(5),
      /** Do not start while the channel is this busy (firmware's polite limit is 25 %). */
      maxChannelUtilPercent: z.number().positive().max(50).default(25),
      replyTimeoutSec: z.number().int().positive().default(180),
      /** Pause between cases so replies, relays and ACKs settle. */
      pauseBetweenCasesSec: z.number().int().min(5).default(20),
      /** Wait before re-sending a packet id, so the gateway radio's own duplicate history has let it go. */
      replayDelayMin: z.number().min(0).default(12),
    })
    .default({
      peerTxSecondsPerRun: 60,
      peerTxSecondsPerHour: 120,
      maxPeerAirUtilTxPercent: 5,
      maxChannelUtilPercent: 25,
      replyTimeoutSec: 180,
      pauseBetweenCasesSec: 20,
      replayDelayMin: 12,
    }),
  expect: z
    .object({
      textChunkLimit: z.number().int().positive().default(200),
      chunkNumbering: z.boolean().default(false),
      /** Inbound turn budget per sender (stress case). Default follows sessionSendRateLimit.maxSends. */
      perSenderTurns: z.number().int().positive().default(10),
      /** Above this noise floor the radio-health case warns that results may come from the site. */
      maxNoiseFloorDbm: z.number().min(-150).max(0).default(-100),
      /** The same for the share of damaged packets. */
      maxDamagedPercent: z.number().min(0).max(100).default(40),
      weakDmHold: z.enum(["hold", "off"]).default("hold"),
    })
    .default({ textChunkLimit: 200, chunkNumbering: false, perSenderTurns: 10, weakDmHold: "hold", maxNoiseFloorDbm: -100, maxDamagedPercent: 40 }),
  /** Unattended runs, see RUNBOOK. Not used by a run you start yourself. */
  auto: z
    .object({
      /** Opt-in groups for the full run. "cli" also checks sending. */
      with: z.array(z.enum(["cli", "stress"])).default(["cli"]),
      pluginDir: z.string().default("~/.openclaw/extensions/meshtastic"),
      /** Where the one-line result goes, through `openclaw message send`. Leave out to only write the report. */
      notify: z.object({ channel: z.string().min(1), target: z.string().min(1), account: z.string().optional() }).optional(),
    })
    .default({ with: ["cli"], pluginDir: "~/.openclaw/extensions/meshtastic" }),
  openclawBin: z.string().default("openclaw"),
  workDir: z.string().default("~/openclaw-radio-tests"),
});

export type HarnessConfig = z.infer<typeof ConfigSchema>;

export function loadConfig(path: string): HarnessConfig {
  const raw = JSON.parse(readFileSync(expandHome(path), "utf8")) as unknown;
  const cfg = ConfigSchema.parse(raw);
  if (cfg.peer.transport === "tcp" && !cfg.peer.host) throw new Error("peer.host is required for tcp");
  if (cfg.peer.transport === "serial" && !cfg.peer.serialPath) throw new Error("peer.serialPath is required for serial");
  cfg.gateway.logFile = expandHome(cfg.gateway.logFile);
  cfg.gateway.stateDir = expandHome(cfg.gateway.stateDir);
  cfg.workDir = expandHome(cfg.workDir);
  cfg.auto.pluginDir = expandHome(cfg.auto.pluginDir);
  return cfg;
}
