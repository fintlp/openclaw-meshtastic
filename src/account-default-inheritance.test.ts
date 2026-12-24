import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { materializeWithHostValidator } from "../tests/host-plugin-schema-validator.js";
import { resolveMeshtasticAccount } from "./accounts.js";
import type { CoreConfig } from "./types.js";

const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
const manifestSchema = manifest.channelConfigs.meshtastic.schema;

// Keys with a default. The host fills schema defaults into the resolved
// config, so these defaults must exist on the root only: on a named account
// they would replace the root value the account is meant to inherit.
const DEFAULTED_KEYS = {
  transport: "tcp",
  dmPolicy: "pairing",
  groupPolicy: "disabled",
  groupTransmit: false,
  groupMonitorMode: "digest",
  chunkNumbering: false,
  dmIdentity: "known-keys",
  commandIdentity: "verified",
  pairingIdentity: "verified",
  approvalIdentity: "key",
  pkiMismatch: "drop",
} as const;

describe("named accounts inherit root settings through the host materializer", () => {
  it("keeps defaults on the root and none on account entries", () => {
    const account = manifestSchema.properties.accounts.additionalProperties.properties;
    for (const [key, value] of Object.entries(DEFAULTED_KEYS)) {
      expect(manifestSchema.properties[key].default, key).toEqual(value);
      expect(account[key].default, key).toBeUndefined();
    }
  });

  it("a named account inherits non-default root values", async () => {
    const value = await materializeWithHostValidator(manifestSchema, {
      host: "192.0.2.10",
      dmPolicy: "allowlist",
      allowFrom: ["!a1b2c3d4"],
      groupPolicy: "allowlist",
      groupMonitorMode: "session",
      chunkNumbering: true,
      dmIdentity: "strict",
      pairingIdentity: "any",
      accounts: { ops: { host: "192.0.2.11" } },
    });
    expect(value.accounts.ops).toEqual({ host: "192.0.2.11" });
    const ops = resolveMeshtasticAccount({ cfg: { channels: { meshtastic: value } } as CoreConfig, accountId: "ops" });
    expect(ops.config.dmPolicy).toBe("allowlist");
    expect(ops.config.groupPolicy).toBe("allowlist");
    expect(ops.config.groupMonitorMode).toBe("session");
    expect(ops.config.chunkNumbering).toBe(true);
    expect(ops.config.dmIdentity).toBe("strict");
    expect(ops.config.pairingIdentity).toBe("any");
  });

  it("an explicit account value still wins, and an unset root still yields the safe default", async () => {
    const value = await materializeWithHostValidator(manifestSchema, {
      host: "192.0.2.10",
      accounts: { ops: { host: "192.0.2.11", dmIdentity: "strict" } },
    });
    const ops = resolveMeshtasticAccount({ cfg: { channels: { meshtastic: value } } as CoreConfig, accountId: "ops" });
    expect(ops.config.dmIdentity).toBe("strict");
    expect(ops.config.dmPolicy).toBe("pairing");
    expect(ops.config.groupTransmit).toBe(false);
    expect(ops.config.pkiMismatch).toBe("drop");
  });
});
