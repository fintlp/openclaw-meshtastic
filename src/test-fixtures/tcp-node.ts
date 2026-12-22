import net from "node:net";
import type { AddressInfo } from "node:net";
import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf";
import { Mesh, Portnums } from "@meshtastic/protobufs";

type FromRadioInit = MessageInitShape<typeof Mesh.FromRadioSchema>;

/** Node number of the simulated gateway radio. */
export const TCP_GATEWAY_NODE = 1;

function frame(payloadVariant: FromRadioInit["payloadVariant"]): Uint8Array {
  const body = toBinary(Mesh.FromRadioSchema, create(Mesh.FromRadioSchema, { payloadVariant }));
  return Uint8Array.from([0x94, 0xc3, body.length >> 8, body.length & 0xff, ...body]);
}

/** A direct message that the radio decrypted with the sender's node key. */
export function pkiDm(from: number, publicKey: Uint8Array, id: number, text: string, reactionTo?: number): Uint8Array {
  return frame({
    case: "packet",
    value: {
      from,
      to: TCP_GATEWAY_NODE,
      id,
      pkiEncrypted: true,
      publicKey,
      payloadVariant: {
        case: "decoded",
        value: {
          portnum: Portnums.PortNum.TEXT_MESSAGE_APP,
          payload: new TextEncoder().encode(text),
          ...(reactionTo !== undefined ? { emoji: 1, replyId: reactionTo } : {}),
        },
      },
    },
  });
}

/** A node advert heard on the mesh, with the node's public key. */
export function advert(from: number, publicKey: Uint8Array, id: number): Uint8Array {
  return frame({
    case: "packet",
    value: {
      from,
      to: 0xffffffff,
      id,
      payloadVariant: {
        case: "decoded",
        value: {
          portnum: Portnums.PortNum.NODEINFO_APP,
          payload: toBinary(
            Mesh.UserSchema,
            create(Mesh.UserSchema, { longName: "Hilltop", shortName: "HT", publicKey }),
          ),
        },
      },
    },
  });
}

/** The TCP API of a node: length-framed protobufs, configuration on request. */
export async function startTcpNode() {
  const sockets = new Set<net.Socket>();
  let configured = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const start = buffer.indexOf(Buffer.from([0x94, 0xc3]));
        if (start < 0 || buffer.length < start + 4) return;
        const end = start + 4 + buffer.readUInt16BE(start + 2);
        if (buffer.length < end) return;
        const message = fromBinary(Mesh.ToRadioSchema, buffer.subarray(start + 4, end));
        buffer = buffer.subarray(end);
        if (message.payloadVariant.case !== "wantConfigId") continue;
        socket.write(frame({ case: "myInfo", value: { myNodeNum: TCP_GATEWAY_NODE } }));
        socket.write(frame({ case: "metadata", value: { firmwareVersion: "2.7.26" } }));
        socket.write(frame({ case: "configCompleteId", value: message.payloadVariant.value }));
        configured += 1;
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    configured: () => configured,
    send: (bytes: Uint8Array) => {
      for (const socket of sockets) socket.write(bytes);
    },
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}
