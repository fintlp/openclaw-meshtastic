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
