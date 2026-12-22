import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** File name of the station history, without account id and extension. */
export const STATION_HISTORY_BASENAME = "meshtastic-station-history";

/** File name of the radio warning feed and its state file, without account id and extension. */
export const RADIO_ALERTS_BASENAME = "meshtastic-radio-alerts";

/**
 * Resolve the directory that persistent plugin state files live in
 * (inbound durability DB).
 *
 * Under vitest this NEVER resolves to the operator's real
 * `~/.openclaw/state`. Tests are expected to install their own per-test
 * path overrides, but a test that forgets one (or whose teardown fires an
 * async write after the override was cleared) would otherwise write live
 * state. (Ported from meshcore src/state-dir.ts — same guard class as the
 * batch-2 review round 1 finding there.)
 */
export function pluginStateDir(): string {
  if (process.env.VITEST) {
    return join(tmpdir(), "meshtastic-vitest-state");
  }
  return join(homedir(), ".openclaw", "state");
}
