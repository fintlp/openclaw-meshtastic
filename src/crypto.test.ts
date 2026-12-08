import { describe, expect, it } from "vitest";
import {
  CHANNEL_ROLE_DISABLED,
  CHANNEL_ROLE_PRIMARY,
  CHANNEL_ROLE_SECONDARY,
  expandPsk,
  resolveChannelKey,
} from "./crypto.js";

// Firmware `defaultpsk` (src/mesh/Channels.cpp), i.e. "AQ==" / CLI simple0.
const DEFAULT_KEY = [
  0xd4, 0xf1, 0xbb, 0x3a, 0x20, 0x29, 0x07, 0x59,
  0xf0, 0xbc, 0xff, 0xab, 0xcf, 0x4e, 0x69, 0x01,
];

describe("expandPsk (mirrors firmware Channels::getKey, #82)", () => {
  it("maps 0x01 (AQ==) to the default key", () => {
    expect(Array.from(expandPsk(Uint8Array.of(1))!)).toEqual(DEFAULT_KEY);
  });

  it("maps single-byte index N to the default key with the last byte raised by N-1", () => {
    const index2 = expandPsk(Uint8Array.of(2))!; // CLI simple1
    expect(Array.from(index2.subarray(0, 15))).toEqual(DEFAULT_KEY.slice(0, 15));
    expect(index2[15]).toBe(0x02);
    expect(expandPsk(Uint8Array.of(10))![15]).toBe(0x0a);
  });

  it("reaches 0xff at index 0xff (8-bit arithmetic like the firmware)", () => {
    expect(expandPsk(Uint8Array.of(0xff))![15]).toBe(0xff);
  });

  it("treats 0x00 and an empty PSK as no key", () => {
    expect(expandPsk(Uint8Array.of(0))).toBeNull();
    expect(expandPsk(new Uint8Array(0))).toBeNull();
  });

  it("uses 16 and 32 byte keys as-is, without aliasing the input", () => {
    const k16 = new Uint8Array(16).fill(5);
    const out = expandPsk(k16)!;
    expect(Array.from(out)).toEqual(Array.from(k16));
    out[0] = 9;
    expect(k16[0]).toBe(5);
    expect(expandPsk(new Uint8Array(32).fill(6))!.length).toBe(32);
  });

  it("zero-pads short AES-128 and AES-256 keys", () => {
    const short128 = expandPsk(Uint8Array.of(1, 2, 3))!;
    expect(short128.length).toBe(16);
    expect(Array.from(short128.subarray(0, 3))).toEqual([1, 2, 3]);
    expect(short128.subarray(3).every((b) => b === 0)).toBe(true);
    const short256 = expandPsk(new Uint8Array(20).fill(4))!;
    expect(short256.length).toBe(32);
    expect(short256.subarray(20).every((b) => b === 0)).toBe(true);
  });

  it("rejects keys longer than 32 bytes", () => {
    expect(expandPsk(new Uint8Array(33))).toBeNull();
  });
});

describe("resolveChannelKey", () => {
  const primary = { psk: Uint8Array.of(1), role: CHANNEL_ROLE_PRIMARY };

  it("lets a SECONDARY channel with an empty PSK inherit the primary key", () => {
    const key = resolveChannelKey({ psk: new Uint8Array(0), role: CHANNEL_ROLE_SECONDARY }, primary);
    expect(Array.from(key!)).toEqual(DEFAULT_KEY);
  });

  it("gives an empty PRIMARY no key (encryption off)", () => {
    expect(resolveChannelKey({ psk: new Uint8Array(0), role: CHANNEL_ROLE_PRIMARY }, undefined)).toBeNull();
  });

  it("gives a SECONDARY no key when the primary is unknown or unencrypted", () => {
    const secondary = { psk: new Uint8Array(0), role: CHANNEL_ROLE_SECONDARY };
    expect(resolveChannelKey(secondary, undefined)).toBeNull();
    expect(
      resolveChannelKey(secondary, { psk: new Uint8Array(0), role: CHANNEL_ROLE_PRIMARY }),
    ).toBeNull();
  });

  it("never yields a key for a DISABLED channel", () => {
    expect(resolveChannelKey({ psk: Uint8Array.of(1), role: CHANNEL_ROLE_DISABLED }, primary)).toBeNull();
  });

  it("keeps the old behaviour for channels without a role", () => {
    expect(Array.from(resolveChannelKey({ psk: Uint8Array.of(1) }, undefined)!)).toEqual(DEFAULT_KEY);
    expect(resolveChannelKey({ psk: undefined }, undefined)).toBeNull();
  });
});
