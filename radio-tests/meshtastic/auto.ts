/** Unattended runs for openclaw-meshtastic. See radio-tests/RUNBOOK.md, "Unattended runs". */
import { fileURLToPath } from "node:url";
import { autoMain } from "../core/auto-run.js";
import { loadConfig } from "./config.js";

autoMain("meshtastic", fileURLToPath(new URL("./run.ts", import.meta.url)), loadConfig).then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
  },
);
