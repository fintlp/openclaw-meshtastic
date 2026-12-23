import { afterEach, describe, expect, it } from "vitest";
import { connectMeshtasticDevice, disconnectMeshtasticDevice } from "./device-client.js";
import { GATEWAY_NODE, startHttpNode, textFrom } from "./test-fixtures/http-node.js";

const ACCOUNT = "http-node-test";

describe("HTTP transport against a simulated node", () => {
  let node: Awaited<ReturnType<typeof startHttpNode>> | undefined;

  afterEach(async () => {
    await disconnectMeshtasticDevice(ACCOUNT);
    node?.close();
    node = undefined;
  });

  it.each(["esp32", "linux"] as const)(
    "delivers every waiting message, unmixed (%s web server)",
    async (kind) => {
      node = await startHttpNode(kind);
      // Still waiting in the node from before this connect.
      node.queue.push(textFrom(9, "early"));
      const handle = await connectMeshtasticDevice({
        accountId: ACCOUNT,
        transport: "http",
        host: "127.0.0.1",
        port: node.port,
        tls: false,
        serialPath: "",
        baudRate: 0,
      });
      const nodes: number[] = [];
      const texts: string[] = [];
      const packets: Array<{ from: number; channel: number; hopStart: number }> = [];
      handle.device.events.onNodeInfoPacket.subscribe((info) => void nodes.push(info.num));
      handle.device.events.onMessagePacket.subscribe((m) => void texts.push(`${m.from}:${m.data}`));
      handle.device.events.onMeshPacket.subscribe(
        (p) => void packets.push({ from: p.from, channel: p.channel, hopStart: p.hopStart }),
      );
      node.queue.push(
        textFrom(20, "one", { channel: 2, hopStart: 3 }),
        textFrom(21, "two"),
        textFrom(22, "three"),
      );

      // The first poll of our reader comes with the library's 3 s interval.
      await expect.poll(() => texts.length, { timeout: 8_000 }).toBe(4);

      expect(texts).toEqual(["9:early", "20:one", "21:two", "22:three"]);
      expect(packets.slice(1)).toEqual([
        { from: 20, channel: 2, hopStart: 3 },
        { from: 21, channel: 0, hopStart: 0 },
        { from: 22, channel: 0, hopStart: 0 },
      ]);
      await expect.poll(() => handle.firmwareVersion, { timeout: 5_000 }).toBe("2.7.26");
      expect(handle.myNodeNum).toBe(GATEWAY_NODE);
      expect(nodes).toEqual([10, 11]);
      expect(node.reads.every((url) => url.endsWith("?all=false"))).toBe(true);
    },
    15_000,
  );
});
