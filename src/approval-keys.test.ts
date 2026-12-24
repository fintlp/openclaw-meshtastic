import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acceptApprovalKey,
  checkApprovalKey,
  hasApprovalKey,
  notePairingKey,
  resetApprovalKeysForTests,
  resetApprovalKey,
  syncApprovalKeysAtStart,
} from "./approval-keys.js";
import { resetNodeBookForTests, setKeyBookPathForTests } from "./node-book.js";
import type { CoreConfig } from "./types.js";

const NUM = 2;
const A = "aa".repeat(32);
const B = "bb".repeat(32);

let dir: string;
let file: string;
const reload = () => resetApprovalKeysForTests({ path: file });
const check = (keySha256: string, paired = false) =>
  checkApprovalKey({ accountId: "default", num: NUM, keySha256, paired });

describe("approval keys (#35)", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "approval-keys-"));
    file = join(dir, "approvals.json");
    setKeyBookPathForTests(join(dir, "keys.json"));
    reload();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetNodeBookForTests();
  });

  it("an accepted key survives a restart and is never replaced", () => {
    expect(check(A)).toBe("unconfirmed");
    expect(acceptApprovalKey("default", NUM, A)).toBe(true);
    reload();
    expect(check(A)).toBe("ok");
    expect(check(B)).toBe("mismatch");
    expect(acceptApprovalKey("default", NUM, B)).toBe(false);
    expect(check(A)).toBe("ok");
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("a pairing approval is valid only for the key that asked for the code", () => {
    notePairingKey("default", NUM, A);
    reload();
    expect(check(B, true)).toBe("unconfirmed");
    // From here on only the owner decides, also for the first key.
    expect(check(A, true)).toBe("unconfirmed");
  });

  it("a key that asked for a code counts only with a pairing approval", () => {
    notePairingKey("default", NUM, A);
    expect(check(A, false)).toBe("unconfirmed");
  });

  it("an old pairing request no longer vouches for its key", () => {
    vi.useFakeTimers();
    notePairingKey("default", NUM, A);
    vi.advanceTimersByTime(8 * 86_400_000);
    expect(check(A, true)).toBe("unconfirmed");
  });

  it("pairing again replaces the key of a removed approval", () => {
    acceptApprovalKey("default", NUM, A);
    notePairingKey("default", NUM, B);
    expect(check(B, true)).toBe("ok");
  });

  it("keeps at most 50 pairing keys", () => {
    for (let num = 100; num < 160; num += 1) notePairingKey("default", num, A);
    expect(JSON.parse(readFileSync(file, "utf8")).pairing).toHaveLength(50);
  });

  it("a re-pin asks the owner again", () => {
    acceptApprovalKey("default", NUM, A);
    resetApprovalKey("default", NUM);
    expect(hasApprovalKey("default", NUM)).toBe(false);
    expect(check(B)).toBe("unconfirmed");
  });

  it("a damaged entry waits for the owner", () => {
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        baselineAt: 1_790_000_000,
        bindings: [{ num: NUM, keySha256: "short", source: "owner" }],
        awaiting: [],
      }),
    );
    expect(check(A)).toBe("unconfirmed");
  });

  it("keeps working in memory when the file cannot be read or written", () => {
    const log = vi.fn();
    resetApprovalKeysForTests({ path: dir }); // a directory, not a file
    const waiting = syncApprovalKeysAtStart({
      accountId: "default",
      accountConfig: { allowFrom: ["!00000002"] },
      coreConfig: {} as CoreConfig,
      log,
    });
    expect(waiting).toEqual([NUM]);
    expect(log.mock.calls.join()).toContain("could not be read");
    acceptApprovalKey("default", NUM, A);
    expect(check(A)).toBe("ok");
  });
});
