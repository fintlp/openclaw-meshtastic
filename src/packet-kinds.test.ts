import { beforeEach, describe, expect, it } from "vitest";
import { countPacket, packetKindOf, packetKinds, resetPacketKindsForTests } from "./packet-kinds.js";

const HOUR = 3_600_000;
const START = 1_800_000_000_000;

beforeEach(() => resetPacketKindsForTests());

describe("packets by kind", () => {
  it("counts per account and forgets after a day", () => {
    expect(packetKinds("default", START)).toBeUndefined();
    countPacket("default", "text", START);
    countPacket("default", "telemetry", START + 5 * HOUR);
    countPacket("default", "telemetry", START + 6 * HOUR);
    countPacket("second", "name", START);
    expect(packetKinds("default", START + 6 * HOUR)).toEqual({ sinceS: 6 * 3600, counts: { text: 1, telemetry: 2 } });
    expect(packetKinds("default", START + 26 * HOUR)).toEqual({ sinceS: 24 * 3600, counts: { telemetry: 2 } });
    expect(packetKinds("default", START + 60 * HOUR)).toBeUndefined();
  });

  it("tells the kind of a packet, also of one that it cannot read", () => {
    const decoded = (portnum: unknown) => packetKindOf({ case: "decoded", value: { portnum } });
    expect([1, 3, 4, 5, 7, 67, 70].map(decoded)).toEqual(["text", "position", "name", "confirmation", "text", "telemetry", "path"]);
    expect([256, "1", undefined].map(decoded)).toEqual(["other", "other", "other"]);
    expect(packetKindOf({ case: "encrypted", value: new Uint8Array([1]) })).toBe("hidden");
    expect(packetKindOf(undefined)).toBe("hidden");
  });
});
