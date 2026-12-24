import http from "node:http";
import type { AddressInfo } from "node:net";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Channel, Mesh, Portnums } from "@meshtastic/protobufs";

type FromRadioInit = MessageInitShape<typeof Mesh.FromRadioSchema>;

/** Public keys the simulated node holds for stations 10 and 11. */
export const NODE_A_KEY = new Uint8Array(32).fill(0x11);
export const NODE_B_KEY = new Uint8Array(32).fill(0x22);

/** Node number of the simulated node. */
export const GATEWAY_NODE = 1;

function fromRadio(payloadVariant: FromRadioInit["payloadVariant"]): Uint8Array {
  return toBinary(Mesh.FromRadioSchema, create(Mesh.FromRadioSchema, { payloadVariant }));
}

/** A direct text message; pkiEncrypted and publicKey as the node stamps them after a PKI decrypt. */
export function textFrom(
  from: number,
  text: string,
  extra: {
    id?: number;
    channel?: number;
    hopStart?: number;
    pkiEncrypted?: boolean;
    publicKey?: Uint8Array;
  } = {},
) {
  return fromRadio({
    case: "packet",
    value: {
      from,
      to: GATEWAY_NODE,
      id: from * 10,
      ...extra,
      payloadVariant: {
        case: "decoded",
        value: {
          portnum: Portnums.PortNum.TEXT_MESSAGE_APP,
          payload: new TextEncoder().encode(text),
        },
      },
    },
  });
}

/**
 * A node's web server API as in firmware 2.7.26. "esp32" (ContentHandler.cpp)
 * answers ?all=true with all waiting messages back to back; "linux"
 * (PiWebServer.cpp) ignores the parameter and always sends one.
 */
export async function startHttpNode(kind: "esp32" | "linux") {
  const queue: Uint8Array[] = [];
  const reads: string[] = [];
  const server = http.createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (req.url?.startsWith("/api/v1/fromradio")) {
      reads.push(req.url);
      const all = kind === "esp32" && req.url.includes("all=true");
      res.end(Buffer.concat(queue.splice(0, all ? queue.length : 1)));
      return;
    }
    const body: Buffer[] = [];
    req.on("data", (chunk: Buffer) => body.push(chunk));
    req.on("end", () => {
      const message = fromBinary(Mesh.ToRadioSchema, Buffer.concat(body));
      if (message.payloadVariant.case === "wantConfigId") {
        queue.push(
          fromRadio({ case: "myInfo", value: { myNodeNum: GATEWAY_NODE } }),
          fromRadio({ case: "nodeInfo", value: { num: 10, user: { longName: "Node A", publicKey: NODE_A_KEY } } }),
          fromRadio({ case: "nodeInfo", value: { num: 11, user: { longName: "Node B", publicKey: NODE_B_KEY } } }),
          fromRadio({ case: "metadata", value: { firmwareVersion: "2.7.26" } }),
          fromRadio({ case: "channel", value: { index: 0, role: Channel.Channel_Role.PRIMARY } }),
          fromRadio({ case: "configCompleteId", value: message.payloadVariant.value }),
        );
      }
      res.end(Buffer.concat(body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    queue,
    reads,
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
