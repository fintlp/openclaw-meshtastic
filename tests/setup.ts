/**
 * Global test isolation for the meshtastic suite.
 *
 * Every test worker redirects OPENCLAW_STATE_DIR and TMPDIR into a per-run
 * root that is deleted after the file finishes, pass or fail.
 *
 * Why this exists: under the gateway's exec environment TMPDIR points at
 * ~/.openclaw/tmp, so bare mkdtemp(join(tmpdir(), "meshtastic-...")) calls in
 * tests land INSIDE the operator's live state tree, and SDK helpers that
 * resolve OpenClaw state from the environment register test agent databases
 * in the real agent-database registry (observed 2026-10-21: 12
 * meshtastic-envelope-* test databases removed from the live registry by
 * openclaw doctor). Never let a test touch the operator's real state.
 * Ported from meshcore commit f1fdbd7 (issue fintlp/openclaw-meshtastic#13).
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { clearAirtimeState } from "../src/airtime.js";
import { clearTurnBudgetState } from "../src/turn-budget.js";
import { resetApprovalKeysForTests } from "../src/approval-keys.js";
import { resetDmReplayHistoryForTests } from "../src/dm-replay.js";
import { setTextSpacingForTests } from "../src/text-pacing.js";

const inheritedTmpdir = process.env.TMPDIR ?? tmpdir();
const runStartedAt = Date.now();
const runRoot = mkdtempSync(join(tmpdir(), "meshtastic-test-run-"));
const stateDir = join(runRoot, "openclaw-state");
const tmpDir = join(runRoot, "tmp");

beforeAll(() => {
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.TMPDIR = tmpDir;
});

// DM replay history (#93) is module state: start every test with an empty,
// memory-only history so tests that reuse a (sender, packet id) pair never
// see each other's DMs as replays. Tests of the history itself opt back into
// a file with setDmReplayPathForTests.
beforeEach(() => {
  resetDmReplayHistoryForTests({ memoryOnly: true });
  resetApprovalKeysForTests({ memoryOnly: true });
});

afterAll(() => {
  rmSync(runRoot, { recursive: true, force: true });
  // Leak tripwire: nothing this run created may remain in the inherited tmp.
  const leaked = readdirSync(inheritedTmpdir)
    .filter((name) => name.startsWith("meshtastic-") && !name.startsWith("meshtastic-test-run-"))
    .filter((name) => {
      try {
        return statSync(join(inheritedTmpdir, name)).birthtimeMs >= runStartedAt - 5000;
      } catch {
        return false;
      }
    });
  if (leaked.length > 0) {
    throw new Error(
      "meshtastic test run leaked " +
        leaked.length +
        " temp dir(s) into " +
        inheritedTmpdir +
        ": " +
        leaked.join(", "),
    );
  }
});

export const testRunRoot = runRoot;
export const testStateDir = stateDir;
export const testTmpDir = tmpDir;

// The inbound turn budget is process-wide state; give every test a fresh one
// so suites that dispatch many turns from one sender stay independent.
beforeEach(() => {
  clearTurnBudgetState();
  clearAirtimeState();
  // Simulated radios have no 2 s text limit; text-pacing.test.ts turns it on.
  setTextSpacingForTests(0);
});
