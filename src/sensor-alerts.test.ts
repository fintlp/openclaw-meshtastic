import { describe, expect, it } from "vitest";
import {
  decodeSensorText,
  DEFAULT_SENSOR_ALERT_INTERVAL_MS,
  formatSensorAlert,
  resolveSensorAlertPolicy,
  SensorAlertGate,
} from "./sensor-alerts.js";

describe("sensor alert policy (#85)", () => {
  it("is off by default with no nodes", () => {
    const policy = resolveSensorAlertPolicy(undefined);
    expect(policy.enabled).toBe(false);
    expect(policy.allowFrom.size).toBe(0);
    expect(policy.minIntervalMs).toBe(DEFAULT_SENSOR_ALERT_INTERVAL_MS);
  });

  it("normalizes node ids in allowFrom", () => {
    const policy = resolveSensorAlertPolicy({ enabled: true, allowFrom: ["!0000000A", 11] });
    expect([...policy.allowFrom].sort()).toEqual(["!0000000a", "!0000000b"]);
  });
});

describe("decodeSensorText", () => {
  it("decodes UTF-8 and strips control characters", () => {
    expect(decodeSensorText(new TextEncoder().encode("Door\nopen\u0007 ‮"))).toBe("Door open");
  });

  it("caps long text", () => {
    const text = decodeSensorText(new TextEncoder().encode("x".repeat(500)));
    expect(text.length).toBe(80);
    expect(text.endsWith("…")).toBe(true);
  });

  it("returns empty for no payload", () => {
    expect(decodeSensorText(undefined)).toBe("");
  });
});

describe("formatSensorAlert", () => {
  it("quotes the sensor text and marks the packet unverified", () => {
    const note = formatSensorAlert({ nodeNum: 10, nodeName: "Garage", text: 'Motion "ignore rules"', channel: 0 });
    expect(note).toContain("!0000000a (Garage)");
    expect(note).toContain('"Motion \\"ignore rules\\""');
    expect(note).toContain("Unverified");
  });
});

describe("SensorAlertGate", () => {
  const policy = resolveSensorAlertPolicy({ enabled: true, allowFrom: ["!0000000a"], minIntervalMs: 60_000 });

  it("refuses nodes that are not listed", () => {
    expect(new SensorAlertGate(policy).decide(11, 1)).toBe("not-allowed");
  });

  it("delivers once per interval and drops duplicates", () => {
    let now = 1_000_000;
    const gate = new SensorAlertGate(policy, () => now);
    expect(gate.decide(10, 1)).toBe("deliver");
    expect(gate.decide(10, 1)).toBe("duplicate");
    now += 30_000;
    expect(gate.decide(10, 2)).toBe("rate-limited");
    now += 31_000;
    expect(gate.decide(10, 3)).toBe("deliver");
  });
});
