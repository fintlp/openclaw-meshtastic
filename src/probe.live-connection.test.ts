import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CoreConfig } from "./types.js";

const { getDeviceMock, nodeCreateMock, nodeDisconnectMock } = vi.hoisted(() => ({
  getDeviceMock: vi.fn(),
  nodeCreateMock: vi.fn(),
  nodeDisconnectMock: vi.fn(),
}));

vi.mock("./device-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device-client.js")>();
  return { ...actual, getMeshtasticDevice: getDeviceMock };
});

vi.mock("@meshtastic/transport-node", () => ({
  TransportNode: { create: nodeCreateMock },
}));

import { probeMeshtastic } from "./probe.js";
import { recordChannelInfo, resetChannelInfoForTests } from "./channel-info.js";

const tcpConfig = {
  channels: { meshtastic: { transport: "tcp", host: "192.0.2.20", port: 4403 } },
} as CoreConfig;

describe("probeMeshtastic with a running channel (TCP)", () => {
  beforeEach(() => {
    getDeviceMock.mockReset();
    nodeCreateMock.mockReset();
    nodeDisconnectMock.mockReset();
    nodeCreateMock.mockResolvedValue({ disconnect: nodeDisconnectMock });
  });

  it("reports from the live connection and never opens a second TCP client", async () => {
    getDeviceMock.mockReturnValue({ accountId: "default", connected: true, myNodeNum: 1 });

    const result = await probeMeshtastic(tcpConfig);

    expect(result.ok).toBe(true);
    expect(nodeCreateMock).not.toHaveBeenCalled();
  });

  it("#90: a live probe carries the node's channels and their encryption mode", async () => {
    getDeviceMock.mockReturnValue({ accountId: "default", connected: true, myNodeNum: 1 });
    recordChannelInfo("default", {
      index: 1,
      role: 2,
      settings: { name: "Ops", psk: new Uint8Array(16).fill(5), $unknown: [{ no: 8, wireType: 0, data: new Uint8Array([1]) }] },
    });
    try {
      const result = await probeMeshtastic(tcpConfig);
      expect(result.ok).toBe(true);
      expect(result.meshChannels).toEqual([
        { index: 1, role: "secondary", name: "Ops", useAead: true, encryption: "aes-ccm" },
      ]);
    } finally {
      resetChannelInfoForTests();
    }
  });

  it("does not take the client slot while the channel is still connecting", async () => {
    getDeviceMock.mockReturnValue({ accountId: "default", connected: false, myNodeNum: null });

    const result = await probeMeshtastic(tcpConfig);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/probe skipped/);
    expect(nodeCreateMock).not.toHaveBeenCalled();
  });

  it("dials and releases the node when no channel connection exists", async () => {
    getDeviceMock.mockReturnValue(undefined);

    const result = await probeMeshtastic(tcpConfig);

    expect(result.ok).toBe(true);
    expect(nodeCreateMock).toHaveBeenCalledTimes(1);
    expect(nodeDisconnectMock).toHaveBeenCalledTimes(1);
  });
});
