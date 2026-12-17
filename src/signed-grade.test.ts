import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateIdentityGate } from "./identity-gate.js";
import {
  KEY_BOOK_MAX_PINS,
  SIGNED_SUSPECT_MAX,
  clearNodeKeyPin,
  getKeyTombstone,
  markNodeKeyManuallyVerified,
  observeNodeKey,
  resetNodeBookForTests,
  revalidateSignedIdentity,
  senderIdentityFromSignedClaim,
  setKeyBookPathForTests,
  setKeyEventSink,
  setNodeBookPathForTests,
} from "./node-book.js";
import type { CoreConfig, MeshtasticSenderIdentity } from "./types.js";

// #90: the "signed" broadcast grade. Defined like pki-verified (the attached
// node's claim plus keybook continuity), annotation only. Generic fixtures.

const KEY_A = Buffer.alloc(32, 0x11).toString("base64");
const KEY_B = Buffer.alloc(32, 0x22).toString("base64");
const sha256 = (b64: string) => createHash("sha256").update(Buffer.from(b64, "base64")).digest("hex");
const NUM = 0x0a0b0c0d;
const BASE_CFG = { channels: { meshtastic: { host: "192.0.2.10" } } } as CoreConfig;

let dir: string;

beforeEach(() => {
  resetNodeBookForTests();
  dir = mkdtempSync(join(tmpdir(), "signed-grade-"));
  setKeyBookPathForTests(join(dir, "keys.json"));
  setNodeBookPathForTests(join(dir, "nodes.json"));
});

afterEach(() => {
  resetNodeBookForTests();
  rmSync(dir, { recursive: true, force: true });
});

describe("senderIdentityFromSignedClaim (#90)", () => {
  it("no key known for the sender: stays psk-grade (no continuity)", () => {
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(id.grade).toBe("psk-grade");
    expect(id.detail).toContain("no continuity");
  });

  it("first sighting pins the key: signed, without fingerprint or continuity claim", () => {
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(id.grade).toBe("signed");
    expect(id.firstContact).toBeUndefined();
    expect(id.keySha256).toBe(sha256(KEY_A));
    expect(id.keyFp).toBeUndefined();
    expect(id.detail).toContain("key continuity not claimed");
  });

  it("a later matching sighting gives continuity: signed without first contact", () => {
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(id.grade).toBe("signed");
    expect(id.firstContact).toBeUndefined();
  });

  it("the node database's key conflicts with the pin: never shown as signed", () => {
    observeNodeKey("default", NUM, KEY_A, "pki-packet");
    observeNodeKey("default", NUM, KEY_B, "pki-packet"); // mismatch, pin kept
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(id.grade).toBe("psk-grade");
    expect(id.detail).toContain("signature not shown");
    expect(id.firstContact).toBeUndefined();
  });

  it("review fix: mesh User/NodeInfo packets never feed the node-database key", () => {
    // Only a mesh advert: anyone can send it, so it is no evidence of the
    // node database. Pinned, but no node-database key known.
    observeNodeKey("default", NUM, KEY_A, "user-packet");
    expect(senderIdentityFromSignedClaim("default", NUM).grade).toBe("psk-grade");
  });

  it("review fix: forged advert carrying the pinned key cannot launder a node DB key conflict", () => {
    // Keybook pins K (KEY_A); the node database then holds K' (KEY_B).
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    observeNodeKey("default", NUM, KEY_B, "nodeinfo"); // node DB replay: K', mismatch
    // Attacker broadcasts a NodeInfo for NUM carrying K: the node ignores it,
    // the plugin sees a pin match on a mesh advert.
    observeNodeKey("default", NUM, KEY_A, "user-packet");
    // A broadcast as NUM signed with K' (verified by the node with K').
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(id.grade).toBe("psk-grade");
    expect(id.keyFp).not.toBeDefined();
  });

  it("a flood of conflicting senders fails closed: no sender is shown as signed", () => {
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    const stored = senderIdentityFromSignedClaim("default", NUM);
    expect(stored.grade).toBe("signed");
    expect(revalidateSignedIdentity("default", NUM, stored)).toEqual(stored);
    const lines: string[] = [];
    setKeyEventSink((line) => lines.push(line));
    for (let i = 0; i <= SIGNED_SUSPECT_MAX; i++) {
      observeNodeKey("default", 0x30000000 + i, KEY_A, "user-packet");
      observeNodeKey("default", 0x30000000 + i, KEY_B, "user-packet");
    }
    expect(senderIdentityFromSignedClaim("default", NUM).grade).toBe("psk-grade");
    expect(lines.filter((l) => l.includes("not shown as signed for any sender"))).toHaveLength(1);
    // Stored signed annotations are not shown as signed on replay either.
    expect(revalidateSignedIdentity("default", NUM, stored).grade).toBe("psk-grade");
    // A clean node database replay does not lift it: the individual marks are gone.
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    expect(senderIdentityFromSignedClaim("default", NUM).grade).toBe("psk-grade");
    // Other accounts are not affected.
    observeNodeKey("other", NUM, KEY_A, "nodeinfo");
    expect(senderIdentityFromSignedClaim("other", NUM).grade).toBe("signed");
  });

  it("review fix: a mismatch from a mesh advert blocks signed until the next clean node DB replay", () => {
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    expect(senderIdentityFromSignedClaim("default", NUM).grade).toBe("signed");
    observeNodeKey("default", NUM, KEY_B, "user-packet"); // conflicting advert
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(id.grade).toBe("psk-grade");
    expect(id.detail).toContain("since the node's last database replay");
    observeNodeKey("default", NUM, KEY_A, "nodeinfo"); // clean replay on reconnect
    expect(senderIdentityFromSignedClaim("default", NUM).grade).toBe("signed");
  });

  it("review fix: a saturated key store (no pin) is never signed", () => {
    for (let i = 1; i <= KEY_BOOK_MAX_PINS; i += 1) {
      const n = 0x200000 + i;
      observeNodeKey("default", n, Buffer.alloc(32, (i % 250) + 1).toString("base64"), "nodeinfo");
      markNodeKeyManuallyVerified("default", n);
    }
    const obs = observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    expect(obs?.status).toBe("saturated");
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(id.grade).toBe("psk-grade");
    expect(id.detail).toContain("no pinned key");
  });

  it("a key that conflicts with an eviction tombstone is never shown as signed", () => {
    // Fill the store so the victim's pin is evicted, leaving a tombstone.
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    for (let i = 1; i <= KEY_BOOK_MAX_PINS; i += 1) {
      observeNodeKey("default", 0x100000 + i, Buffer.alloc(32, (i % 250) + 1).toString("base64"), "nodeinfo");
    }
    expect(getKeyTombstone("default", NUM)).not.toBeNull();
    observeNodeKey("default", NUM, KEY_B, "nodeinfo"); // different key: mismatch vs tombstone
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(id.grade).toBe("psk-grade");
    expect(id.detail).toContain("signature not shown");
  });

  it("right after an operator re-pin (no pin yet): psk-grade until the next sighting", () => {
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    clearNodeKeyPin("default", NUM);
    expect(senderIdentityFromSignedClaim("default", NUM).grade).toBe("psk-grade");
    observeNodeKey("default", NUM, KEY_B, "nodeinfo");
    expect(senderIdentityFromSignedClaim("default", NUM).grade).toBe("signed");
  });

  it("invalid node numbers stay psk-grade", () => {
    expect(senderIdentityFromSignedClaim("default", 0).grade).toBe("psk-grade");
    expect(senderIdentityFromSignedClaim("default", 0xffffffff).grade).toBe("psk-grade");
  });
});

describe("revalidateSignedIdentity on replay (#90)", () => {
  it("keeps a signed annotation whose key is still the pin", () => {
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    const id = senderIdentityFromSignedClaim("default", NUM);
    expect(revalidateSignedIdentity("default", NUM, id)).toEqual(id);
  });

  it("downgrades a signed annotation whose key is no longer the pin", () => {
    const stale: MeshtasticSenderIdentity = { grade: "signed", keySha256: sha256(KEY_A), keyFp: "aaaaaaaaaaaa" };
    observeNodeKey("default", NUM, KEY_B, "nodeinfo");
    const id = revalidateSignedIdentity("default", NUM, stale);
    expect(id.grade).toBe("psk-grade");
    expect(id.detail).toContain("no longer matches");
  });

  it("downgrades a signed annotation without key evidence, and leaves other grades alone", () => {
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    expect(revalidateSignedIdentity("default", NUM, { grade: "signed" }).grade).toBe("psk-grade");
    const pki: MeshtasticSenderIdentity = { grade: "pki-verified", keySha256: "x" };
    expect(revalidateSignedIdentity("default", NUM, pki)).toBe(pki);
  });
});

describe("identity gate grants nothing for signed (#90)", () => {
  const modes: Array<Record<string, unknown>> = [
    {},
    { dmIdentity: "strict" },
    { dmIdentity: "known-keys" },
    { dmIdentity: "off" },
    { commandIdentity: "policy" },
    { pkiMismatch: "unverified" },
    { pkiManuallyVerified: [`!${NUM.toString(16)}`] },
  ];
  const owner = {
    channels: { meshtastic: { host: "192.0.2.10" } },
    commands: { ownerAllowFrom: [`meshtastic:!${NUM.toString(16)}`] },
  } as unknown as CoreConfig;

  for (const coreConfig of [BASE_CFG, owner]) {
    for (const accountConfig of modes) {
      for (const isGroup of [true, false]) {
        for (const replay of [false, true]) {
          it(`same decision as psk-grade: group=${isGroup} replay=${replay} owner=${coreConfig === owner} ${JSON.stringify(accountConfig)}`, () => {
            observeNodeKey("default", NUM, KEY_A, "nodeinfo");
            observeNodeKey("default", NUM, KEY_A, "nodeinfo");
            const run = (identity: MeshtasticSenderIdentity) =>
              evaluateIdentityGate({
                accountId: "default",
                senderNodeNum: NUM,
                isGroup,
                senderIdentity: identity,
                accountConfig: accountConfig as never,
                coreConfig,
                replay,
              });
            const signed = run({ grade: "signed", keySha256: sha256(KEY_A), keyFp: "abc" });
            const psk = run({ grade: "psk-grade" });
            expect(signed.action).toBe(psk.action);
            expect(signed.reason).toBe(psk.reason);
            expect(signed.suppressCommands).toBe(psk.suppressCommands);
          });
        }
      }
    }
  }

  it("group traffic never carries command authority, signed or not", () => {
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    observeNodeKey("default", NUM, KEY_A, "nodeinfo");
    const decision = evaluateIdentityGate({
      accountId: "default",
      senderNodeNum: NUM,
      isGroup: true,
      senderIdentity: { grade: "signed", keySha256: sha256(KEY_A) },
      accountConfig: {} as never,
      coreConfig: BASE_CFG,
    });
    expect(decision.action).toBe("admit");
    expect(decision.suppressCommands).toBe(true);
    expect(decision.grade).toBe("signed");
  });
});
