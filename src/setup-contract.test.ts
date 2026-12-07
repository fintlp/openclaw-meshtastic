/**
 * Setup contract (#63): the runtime contract and the package.json projection
 * must agree, and the contract path must give the same config as the legacy
 * adapter it wraps.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { meshtasticPlugin } from "./channel.js";
import { meshtasticSetupAdapter, meshtasticSetupContract } from "./setup-core.js";
import type { CoreConfig } from "./types.js";

const ACCOUNT_ID = "default";

type PackageJson = { openclaw: { channel: Record<string, unknown> } };
const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as PackageJson;

function viaContract(input: Record<string, unknown>, cfg: CoreConfig = {} as CoreConfig) {
  return meshtasticSetupContract.applyAccountConfig({ cfg, accountId: ACCOUNT_ID, input }) as CoreConfig;
}

function viaLegacy(input: Record<string, unknown>, cfg: CoreConfig = {} as CoreConfig) {
  return meshtasticSetupAdapter.applyAccountConfig({
    cfg,
    accountId: ACCOUNT_ID,
    // biome-ignore lint/suspicious/noExplicitAny: legacy input bag
    input: input as any,
  }) as CoreConfig;
}

describe("meshtastic setup contract", () => {
  it("is what the channel plugin exposes, without the deprecated setup slot", () => {
    expect(meshtasticPlugin.setupContract).toBe(meshtasticSetupContract);
    expect(meshtasticPlugin.setup).toBeUndefined();
  });

  it("matches openclaw.channel.setup.fields in package.json", () => {
    expect(packageJson.openclaw.channel.setup).toEqual(meshtasticSetupContract.metadata);
  });

  it("no longer declares the deprecated cliAddOptions", () => {
    expect(packageJson.openclaw.channel).not.toHaveProperty("cliAddOptions");
  });

  it("keeps the CLI flag names", () => {
    expect(meshtasticSetupContract.metadata.fields.map((field) => field.cli.flags)).toEqual([
      "--transport <mode>",
      "--host <host>",
      "--tls",
      "--serial-path <path>",
      "--baud-rate <n>",
      "--dm-policy <policy>",
      "--group-transmit",
      "--use-env",
    ]);
  });

  it.each([
    { host: "node.local" },
    { transport: "tcp", host: "node.local:4401" },
    { transport: "HTTP", host: "node.local", tls: true },
    { transport: "serial", serialPath: "/dev/ttyUSB0", baudRate: "460800" },
    { transport: "serial", serialPath: "/dev/ttyUSB0", baudRate: "123" },
    { host: "192.0.2.10", dmPolicy: "allowlist" },
    { host: "node.local", dmPolicy: "bogus" },
    { transport: "tcp", host: "node.local", groupTransmit: true },
    { host: "node.local", name: "Shelf node", useEnv: false },
  ])("writes the same config as the legacy adapter for %o", (input) => {
    expect(viaContract(input)).toEqual(viaLegacy(input));
  });

  it("keeps pairing and group transmit off unless the flags are passed", () => {
    const section = viaContract({ transport: "tcp", host: "node.local" }).channels?.meshtastic;
    expect(section?.dmPolicy).toBeUndefined();
    expect(section?.groupTransmit).toBeUndefined();
  });

  it("rejects options it does not declare", () => {
    const parsed = meshtasticSetupContract.parseInput({ host: "node.local", port: "4404" });
    expect(parsed.ok).toBe(false);
  });

  it("still requires a host or serial path unless --use-env is set", () => {
    const validate = (input: Record<string, unknown>) =>
      meshtasticSetupContract.validateInput?.({ cfg: {} as CoreConfig, accountId: ACCOUNT_ID, input });
    expect(validate({ useEnv: false })).toMatch(/host|serialPath/);
    expect(validate({ host: "node.local", useEnv: false })).toBeNull();
    expect(validate({ serialPath: "/dev/ttyUSB0", useEnv: false })).toBeNull();
    expect(validate({ useEnv: true })).toBeNull();
  });
});
