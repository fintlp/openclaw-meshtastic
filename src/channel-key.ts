import { isPublicChannelPsk } from "./ok-to-mqtt.js";

/**
 * Whether a channel's key is publicly known (#83).
 *
 * "public": no encryption, the published default key (LongFast) or one of its
 * single-byte simpleN variants. Anyone in range can read the channel and post
 * on it with any sender number.
 * "private": a custom 16- or 32-byte key (or a short custom key the firmware
 * pads with zeros).
 */
export type ChannelKeyClass = "public" | "private";

/** Channel.Role from the Meshtastic protobufs. */
const ROLE_DISABLED = 0;
const ROLE_PRIMARY = 1;
const ROLE_SECONDARY = 2;

type ChannelEntry = { role: number | undefined; psk: Uint8Array | undefined };

/**
 * Channel table as the node reports it at connect time.
 *
 * Mirrors the firmware's key choice (Channels::getKey): a SECONDARY channel
 * with an empty PSK uses the PRIMARY channel's key, so it is only as public
 * as the primary. An empty PSK on any other channel means no encryption.
 * A disabled channel, or one the node has not reported yet, has no class.
 */
export class ChannelKeyTable {
  private readonly entries = new Map<number, ChannelEntry>();

  set(index: number, role: number | undefined, psk: Uint8Array | undefined): void {
    if (role === ROLE_DISABLED) {
      this.entries.delete(index);
      return;
    }
    this.entries.set(index, { role, psk });
  }

  classOf(index: number): ChannelKeyClass | undefined {
    const entry = this.entries.get(index);
    if (!entry) {
      return undefined;
    }
    let psk = entry.psk;
    if ((!psk || psk.length === 0) && entry.role === ROLE_SECONDARY) {
      const primary = [...this.entries.values()].find((e) => e.role === ROLE_PRIMARY);
      if (!primary) {
        return undefined;
      }
      psk = primary.psk;
    }
    return isPublicChannelPsk(psk) ? "public" : "private";
  }

  /** Indices with a known class, ascending. */
  indices(): number[] {
    return [...this.entries.keys()].sort((a, b) => a - b);
  }
}

export function formatPublicChannelWarning(accountId: string, index: number): string {
  return (
    `[${accountId}] meshtastic channel ${index} uses a publicly known key (default key, simpleN or no encryption) ` +
    `and groupPolicy admits it: any node in range can read it and post as any sender, ` +
    `so a sender allowlist on this channel is not proof of identity`
  );
}
