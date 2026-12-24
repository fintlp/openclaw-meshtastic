import { describe, expect, it, vi } from "vitest";

const { configListeners, nodeInfoListeners, telemetryListeners } = vi.hoisted(() => ({
  configListeners: [] as Array<(config: unknown) => void>,
  nodeInfoListeners: [] as Array<(info: unknown) => void>,
  telemetryListeners: [] as Array<(packet: unknown) => void>,
}));

vi.mock("@meshtastic/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@meshtastic/core")>();
  class FakeMeshDevice {
    events = {
      onDeviceStatus: { subscribe: () => () => undefined },
      onMyNodeInfo: {
        subscribe: (fn: (info: unknown) => void) => {
          nodeInfoListeners.push(fn);
          return () => undefined;
        },
      },
      onTelemetryPacket: {
        subscribe: (fn: (packet: unknown) => void) => {
          telemetryListeners.push(fn);
          return () => undefined;
        },
      },
      onConfigPacket: {
        subscribe: (fn: (config: unknown) => void) => {
          configListeners.push(fn);
          return () => undefined;
        },
      },
    };
    async disconnect() {}
  }
  return { ...actual, MeshDevice: FakeMeshDevice };
});

vi.mock("@meshtastic/transport-node", () => ({
  TransportNode: { create: vi.fn(async () => ({})) },
}));

import { getAccountRadio, getNodeAirtime } from "./airtime.js";
import { clearChannelInfo, getChannelInfo, listChannelInfo, recordChannelInfo } from "./channel-info.js";
import { connectMeshtasticDevice, disconnectMeshtasticDevice } from "./device-client.js";
import { MESHTASTIC_FALLBACK_RADIO } from "./lora-radio.js";

describe("connectMeshtasticDevice LoRa settings", () => {
  it("records the node's LoRa preset for airtime accounting and survives junk config packets", async () => {
    await connectMeshtasticDevice({
      accountId: "acct-lora",
      transport: "tcp",
      host: "192.0.2.21",
      port: 4403,
      tls: false,
      serialPath: "",
      baudRate: 115200,
      autoConfigure: false,
    });
    const emit = (config: unknown) => configListeners.forEach((fn) => fn(config));
    expect(getAccountRadio("acct-lora", MESHTASTIC_FALLBACK_RADIO).reported).toBe(false);

    emit({ payloadVariant: { case: "device", value: {} } });
    emit(null);
    expect(getAccountRadio("acct-lora", MESHTASTIC_FALLBACK_RADIO).reported).toBe(false);

    emit({ payloadVariant: { case: "lora", value: { usePreset: true, modemPreset: 1 } } });
    expect(getAccountRadio("acct-lora", MESHTASTIC_FALLBACK_RADIO)).toEqual({
      radio: { bandwidthHz: 125_000, spreadingFactor: 12, codingRate: 8, preambleSymbols: 16 },
      reported: true,
    });

    await disconnectMeshtasticDevice("acct-lora");
  });

  it("names an unnamed primary channel after the preset, whatever arrives first", async () => {
    const id = "acct-preset";
    await connectMeshtasticDevice({
      accountId: id,
      transport: "tcp",
      host: "192.0.2.22",
      port: 4403,
      tls: false,
      serialPath: "",
      baudRate: 115200,
      autoConfigure: false,
    });
    const lora = (value: unknown) => configListeners.at(-1)?.({ payloadVariant: { case: "lora", value } });
    const shown = () => listChannelInfo(id).map((c) => [c.name, c.presetName]);

    recordChannelInfo(id, { index: 0, role: 1, settings: {} });
    recordChannelInfo(id, { index: 1, role: 2, settings: {} });
    expect(shown()).toEqual([["", undefined], ["", undefined]]);
    lora({ usePreset: true, modemPreset: 0 });
    expect(shown()).toEqual([["", "LongFast"], ["", undefined]]);
    expect(getChannelInfo(id, 0)?.presetName).toBe("LongFast");
    lora({ usePreset: true, modemPreset: 7 });
    expect(shown()[0]).toEqual(["", "LongMod"]);
    lora({ usePreset: false, modemPreset: 0 });
    expect(shown()[0]).toEqual(["", "Custom"]);
    // A preset from newer firmware is not guessed.
    lora({ usePreset: true, modemPreset: 99 });
    expect(shown()[0]).toEqual(["", undefined]);

    lora({ usePreset: true, modemPreset: 4 });
    recordChannelInfo(id, { index: 0, role: 1, settings: { name: "Ops" } });
    expect(shown()[0]).toEqual(["Ops", undefined]);

    // A new connection starts without the old preset.
    clearChannelInfo(id);
    recordChannelInfo(id, { index: 0, role: 1, settings: {} });
    expect(shown()).toEqual([["", undefined]]);
    await disconnectMeshtasticDevice(id);
  });

  it("records the node's own airtime telemetry and ignores other nodes and other variants", async () => {
    await connectMeshtasticDevice({
      accountId: "acct-telemetry",
      transport: "tcp",
      host: "192.0.2.22",
      port: 4403,
      tls: false,
      serialPath: "",
      baudRate: 115200,
      autoConfigure: false,
    });
    const emit = (packet: unknown) => telemetryListeners.forEach((fn) => fn(packet));
    const metrics = { case: "deviceMetrics", value: { airUtilTx: 3.2, channelUtilization: 18.5 } };

    // Before the node number is known, nothing counts.
    emit({ from: 7, data: { variant: metrics } });
    expect(getNodeAirtime("acct-telemetry")).toBeUndefined();

    nodeInfoListeners.forEach((fn) => fn({ myNodeNum: 7 }));
    emit({ from: 8, data: { variant: metrics } });
    emit({ from: 7, data: { variant: { case: "environmentMetrics", value: { temperature: 20 } } } });
    emit(null);
    expect(getNodeAirtime("acct-telemetry")).toBeUndefined();

    emit({ from: 7, data: { variant: metrics } });
    expect(getNodeAirtime("acct-telemetry")).toMatchObject({ txPercent: 3.2, channelPercent: 18.5 });

    await disconnectMeshtasticDevice("acct-telemetry");
  });
});
