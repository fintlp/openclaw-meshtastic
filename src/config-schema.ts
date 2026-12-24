import {
  DmPolicySchema,
  GroupPolicySchema,
  MarkdownConfigSchema,
  ReplyRuntimeConfigSchemaShape,
  ToolPolicySchema,
  buildChannelConfigSchema,
  requireOpenAllowFrom,
} from "openclaw/plugin-sdk/channel-config-schema";
import { z } from "zod";
import { meshtasticChannelConfigUiHints } from "./config-ui-hints.js";
import { parseManualVerificationEntry, parseMeshtasticNodeNum } from "./normalize.js";

const TOOLS_BY_SENDER_MIGRATION =
  "toolsBySender is deny-only; move allowlists to groups.<id>.tools.allow or the dedicated agent";

const MeshtasticToolsBySenderKeySchema = z.string().regex(
  /^(?:\*|(?:id:|channel:meshtastic:)!(?!0{8}$)(?![fF]{8}$)[0-9a-fA-F]{8})$/,
  'keys must be "*", "id:!xxxxxxxx", or "channel:meshtastic:!xxxxxxxx" with a full non-reserved 8-hex node id; migrate a bare "!xxxxxxxx" key to "id:!xxxxxxxx"',
);

const MeshtasticToolsBySenderRuleSchema = z
  .object(
    {
      deny: z
        .array(
          z
            .string()
            .trim()
            .min(1, "toolsBySender deny selectors must be non-blank")
            .regex(/\S/, "toolsBySender deny selectors must be non-blank"),
        )
        .min(1, "toolsBySender rules require at least one non-blank deny selector"),
    },
    { error: TOOLS_BY_SENDER_MIGRATION },
  )
  .strict();

const MeshtasticToolsBySenderSchema = z
  .record(MeshtasticToolsBySenderKeySchema, MeshtasticToolsBySenderRuleSchema, {
    error: (issue) =>
      issue.code === "invalid_key"
        ? issue.issues.map((nested) => nested.message).join("; ")
        : undefined,
  })
  .superRefine((rules, ctx) => {
    const canonicalKeys = new Map<string, string>();
    for (const key of Object.keys(rules)) {
      if (key === "*") {
        continue;
      }
      const canonical = key.toLowerCase().replace(/^channel:meshtastic:/, "id:");
      const previous = canonicalKeys.get(canonical);
      if (previous) {
        ctx.addIssue({
          code: "custom",
          path: [key],
          message:
            "duplicate toolsBySender rule for canonical node " +
            canonical.replace(/^id:/, "") +
            '; remove "' + previous + '" or "' + key + '"',
        });
      } else {
        canonicalKeys.set(canonical, key);
      }
    }
  });

const MeshtasticGroupSchema = z
  .object({
    requireMention: z.boolean().optional(),
    tools: ToolPolicySchema,
    toolsBySender: MeshtasticToolsBySenderSchema.optional(),
    skills: z.array(z.string()).optional(),
    enabled: z.boolean().optional(),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    systemPrompt: z.string().optional(),
  })
  .strict();

const MeshtasticTransportSchema = z.enum(["http", "tcp", "serial"]);

const MeshtasticSessionSendRateLimitSchema = z
  .object({
    enabled: z.boolean().optional().default(true),
    maxSends: z.number().int().min(1).optional().default(10),
    maxBytes: z.number().int().min(1).optional().default(2_210),
    windowMs: z.number().int().min(1_000).optional().default(600_000),
    groupMaxSends: z.number().int().min(1).optional().default(3),
  })
  .strict();

/** Node-id list for PKI operator actions (issue #7): each entry must parse as a real node id (never 0, never the broadcast number). */
const MeshtasticNodeIdListSchema = z.array(z.string()).refine(
  (entries) =>
    entries.every((entry) => {
      const num = parseMeshtasticNodeNum(entry);
      return num !== undefined && num > 0 && num < 0xffffffff;
    }),
  { message: 'entries must be Meshtastic node ids (e.g. "!a1b2c3d4", "node:123", or decimal)' },
);

/** pkiManuallyVerified entries (issue #33): a node id, or key-bound as !id=<base64 of exactly 32 bytes>. */
const MeshtasticManualVerificationListSchema = z.array(z.string()).refine(
  (entries) =>
    entries.every((entry) => {
      const parsed = parseManualVerificationEntry(entry);
      return parsed !== null && !parsed.keyInvalid;
    }),
  {
    message:
      "entries must be Meshtastic node ids, optionally key-bound as !id=<base64 of exactly 32 bytes>",
  },
);

const MeshtasticAccountSchemaBase = z
  .object({
    name: z.string().optional(),
    enabled: z.boolean().optional(),
    transport: MeshtasticTransportSchema.optional(),
    host: z.string().optional(),
    port: z.number().int().min(1).max(65535).optional(),
    tls: z.boolean().optional(),
    serialPath: z.string().optional(),
    baudRate: z.number().int().min(9600).max(921600).optional(),
    dmPolicy: DmPolicySchema.optional(),
    allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    defaultTo: z.string().optional(),
    groupPolicy: GroupPolicySchema.optional(),
    groupAllowFrom: z.array(z.union([z.string(), z.number()])).optional(),
    groupTransmit: z.boolean().optional(),
    groupMonitorMode: z.enum(["digest", "session"]).optional(),
    reportFooter: z.boolean().optional(),
    groupLog: z
      .object({
        retentionHours: z.number().int().min(1).max(8760).optional(),
        maxBytes: z.number().int().min(65_536).max(104_857_600).optional(),
        reactions: z.boolean().optional(),
        respectOkToMqtt: z.boolean().optional(),
        ownNodes: z.array(z.union([z.string(), z.number()])).optional(),
      })
      .strict()
      .optional(),
    groupAlerts: z
      .object({
        enabled: z.boolean().optional(),
        keywords: z.array(z.string().trim().min(2).max(64)).max(50).optional(),
        channels: z.array(z.number().int().min(0).max(7)).optional(),
        maxPerHour: z.number().int().min(1).max(60).optional(),
      })
      .strict()
      .optional(),
    radioAlerts: z
      .object({
        enabled: z.boolean().optional(),
        noiseRiseDb: z.number().min(0).max(60).optional(),
        noiseLimitDbm: z.number().min(-150).max(0).optional(),
        receptionDropPercent: z.number().min(0).max(100).optional(),
        batteryLowPercent: z.number().int().min(0).max(90).optional(),
        quietHours: z.number().int().min(0).max(720).optional(),
        watchNodes: z
          .array(
            z
              .object({
                id: z.string().regex(/^![0-9a-fA-F]{8}$/),
                label: z.string().max(32).optional(),
                quietHours: z.number().int().min(0).max(720).optional(),
                batteryLowPercent: z.number().int().min(0).max(90).optional(),
              })
              .strict(),
          )
          .max(50)
          .optional(),
        reminderDays: z.number().int().min(0).max(90).optional(),
      })
      .strict()
      .optional(),
    sensorAlerts: z
      .object({
        enabled: z.boolean().optional(),
        allowFrom: z.array(z.union([z.string(), z.number()])).optional(),
        minIntervalMs: z.number().int().min(10_000).max(86_400_000).optional(),
      })
      .strict()
      .optional(),
    groups: z.record(z.string(), MeshtasticGroupSchema.optional()).optional(),
    channels: z.array(z.number().int().min(0).max(7)).optional(),
    mentionPatterns: z.array(z.string()).optional(),
    markdown: MarkdownConfigSchema,
    ...ReplyRuntimeConfigSchemaShape,
    textChunkLimit: z.number().int().min(40).max(500).optional(),
    chunkNumbering: z.boolean().optional(),
    sendRateLimit: z
      .object({
        enabled: z.boolean().optional(),
        maxSends: z.number().int().min(1).optional(),
        windowMs: z.number().int().min(1_000).optional(),
        groupMaxSends: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
    sessionSendRateLimit: MeshtasticSessionSendRateLimitSchema.optional(),
    airtimeBudget: z
      .object({
        enabled: z.boolean().optional(),
        dutyCyclePercent: z.number().gt(0).max(100).optional(),
        windowMs: z.number().int().min(60_000).max(86_400_000).optional(),
        nodeCeilingPercent: z.number().gt(0).max(100).optional(),
        busyChannelPercent: z.number().min(0).max(100).optional(),
      })
      .strict()
      .optional(),
    inboundTurnBudget: z
      .object({
        enabled: z.boolean().optional(),
        perSender: z.number().int().min(1).max(1_000).optional(),
        perAccount: z.number().int().min(1).max(10_000).optional(),
        windowMs: z.number().int().min(10_000).max(86_400_000).optional(),
      })
      .strict()
      .optional(),
    logInboundMessageContent: z.boolean().optional(),
    linkWatchdogSeconds: z.union([z.literal(0), z.number().int().min(60).max(3_600)]).optional(),
    dmIdentity: z.enum(["known-keys", "strict", "off"]).optional(),
    commandIdentity: z.enum(["verified", "policy"]).optional(),
    pairingIdentity: z.enum(["verified", "any"]).optional(),
    approvalIdentity: z.enum(["key", "number"]).optional(),
    weakDmHold: z.enum(["hold", "off"]).optional(),
    nodeBookExpiryDays: z.number().int().min(0).max(3650).optional(),
    stationHistoryDays: z.number().int().min(0).max(365).optional(),
    pkiMismatch: z.enum(["unverified", "drop"]).optional(),
    pkiRepin: MeshtasticNodeIdListSchema.optional(),
    pkiManuallyVerified: MeshtasticManualVerificationListSchema.optional(),
    durability: z
      .object({
        enabled: z.boolean().optional(),
        retentionDays: z.number().int().min(1).max(365).optional(),
        maxEvents: z.number().int().min(100).optional(),
        pruneBatch: z.number().int().min(10).optional(),
        maxReplayAgeMs: z.number().int().min(60_000).optional(),
        maxDispatchAttempts: z.number().int().min(1).max(10).optional(),
        leaseMs: z.number().int().min(10_000).optional(),
        dbPath: z.string().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const MeshtasticAccountSchema = MeshtasticAccountSchemaBase.superRefine((value, ctx) => {
  requireOpenAllowFrom({
    policy: value.dmPolicy,
    allowFrom: value.allowFrom,
    ctx,
    path: ["allowFrom"],
    message:
      'channels.meshtastic.dmPolicy="open" requires channels.meshtastic.allowFrom to include "*"',
  });
});

// Defaults live on the root only. The host fills schema defaults into the
// resolved config, so a default on a named account would replace the root
// value it is meant to inherit (dmIdentity "strict" on the root would come
// back as "known-keys" on every named account).
export const MeshtasticConfigSchema = MeshtasticAccountSchemaBase.extend({
  transport: MeshtasticTransportSchema.optional().default("tcp"),
  dmPolicy: DmPolicySchema.optional().default("pairing"),
  groupPolicy: GroupPolicySchema.optional().default("disabled"),
  groupTransmit: z.boolean().optional().default(false),
  groupMonitorMode: z.enum(["digest", "session"]).optional().default("digest"),
  chunkNumbering: z.boolean().optional().default(false),
  dmIdentity: z.enum(["known-keys", "strict", "off"]).optional().default("known-keys"),
  commandIdentity: z.enum(["verified", "policy"]).optional().default("verified"),
  pairingIdentity: z.enum(["verified", "any"]).optional().default("verified"),
  approvalIdentity: z.enum(["key", "number"]).optional().default("key"),
  pkiMismatch: z.enum(["unverified", "drop"]).optional().default("drop"),
  nodeBookExpiryDays: z.number().int().min(0).max(3650).optional().default(30),
  stationHistoryDays: z.number().int().min(0).max(365).optional().default(0),
  sessionSendRateLimit: MeshtasticSessionSendRateLimitSchema.optional().default({
    enabled: true,
    maxSends: 10,
    maxBytes: 2_210,
    windowMs: 600_000,
    groupMaxSends: 3,
  }),
  accounts: z.record(z.string(), MeshtasticAccountSchema.optional()).optional(),
  defaultAccount: z.string().optional(),
}).superRefine((value, ctx) => {
  requireOpenAllowFrom({
    policy: value.dmPolicy,
    allowFrom: value.allowFrom,
    ctx,
    path: ["allowFrom"],
    message:
      'channels.meshtastic.dmPolicy="open" requires channels.meshtastic.allowFrom to include "*"',
  });
});

export const MeshtasticChannelConfigSchema = buildChannelConfigSchema(MeshtasticConfigSchema, {
  uiHints: meshtasticChannelConfigUiHints,
});
