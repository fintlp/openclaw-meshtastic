import { describe, expect, it } from "vitest";
import { expandPsk } from "./crypto.js";
import {
  isPublicChannelPsk,
  mayLogGroupText,
  resolveOkToMqttPolicy,
  senderAllowsInternet,
} from "./ok-to-mqtt.js";

describe("senderAllowsInternet", () => {
  it("reads bit 0 and treats a missing bitfield as not OK, like firmware", () => {
    expect(senderAllowsInternet(1)).toBe(true);
    expect(senderAllowsInternet(3)).toBe(true);
    expect(senderAllowsInternet(0)).toBe(false);
    expect(senderAllowsInternet(2)).toBe(false);
    expect(senderAllowsInternet(undefined)).toBe(false);
  });
});

describe("isPublicChannelPsk", () => {
  it("treats no key, the default key and its single-byte variants as public", () => {
    expect(isPublicChannelPsk(undefined)).toBe(true);
    expect(isPublicChannelPsk(new Uint8Array([]))).toBe(true);
    expect(isPublicChannelPsk(new Uint8Array([0]))).toBe(true);
    expect(isPublicChannelPsk(new Uint8Array([1]))).toBe(true);
    expect(isPublicChannelPsk(new Uint8Array([5]))).toBe(true);
  });
  it("treats the default key pasted as full bytes as public", () => {
    expect(isPublicChannelPsk(expandPsk(new Uint8Array([1]))!)).toBe(true);
  });
  it("treats a custom 16 or 32 byte key as private", () => {
    expect(isPublicChannelPsk(new Uint8Array(16).fill(7))).toBe(false);
    expect(isPublicChannelPsk(new Uint8Array(32).fill(9))).toBe(false);
  });
});

describe("mayLogGroupText", () => {
  const on = resolveOkToMqttPolicy({ respectOkToMqtt: true });
  it("defaults to ignoring the flag: everything admitted is logged", () => {
    const policy = resolveOkToMqttPolicy(undefined);
    expect(policy.respect).toBe(false);
    expect(mayLogGroupText({ policy, senderNodeNum: 2, channelIsPublic: true, bitfield: 0 })).toBe(true);
  });
  it("skips a public-channel text without OK to MQTT and logs one with it", () => {
    expect(mayLogGroupText({ policy: on, senderNodeNum: 2, channelIsPublic: true, bitfield: 0 })).toBe(false);
    expect(mayLogGroupText({ policy: on, senderNodeNum: 2, channelIsPublic: true, bitfield: undefined })).toBe(false);
    expect(mayLogGroupText({ policy: on, senderNodeNum: 2, channelIsPublic: true, bitfield: 1 })).toBe(true);
  });
  it("fails closed when the channel key is not known yet", () => {
    expect(mayLogGroupText({ policy: on, senderNodeNum: 2, channelIsPublic: undefined, bitfield: 0 })).toBe(false);
  });
  it("always logs a channel with a private key", () => {
    expect(mayLogGroupText({ policy: on, senderNodeNum: 2, channelIsPublic: false, bitfield: undefined })).toBe(true);
  });
  it("always logs nodes on the ownNodes list, in any id form", () => {
    const policy = resolveOkToMqttPolicy({ respectOkToMqtt: true, ownNodes: ["!0000ABCD", 2] });
    expect(mayLogGroupText({ policy, senderNodeNum: 0xabcd, channelIsPublic: true, bitfield: 0 })).toBe(true);
    expect(mayLogGroupText({ policy, senderNodeNum: 2, channelIsPublic: true, bitfield: undefined })).toBe(true);
    expect(mayLogGroupText({ policy, senderNodeNum: 3, channelIsPublic: true, bitfield: 0 })).toBe(false);
  });
  it("logs everything when turned off", () => {
    const policy = resolveOkToMqttPolicy({ respectOkToMqtt: false });
    expect(mayLogGroupText({ policy, senderNodeNum: 2, channelIsPublic: true, bitfield: 0 })).toBe(true);
    expect(mayLogGroupText({ policy, senderNodeNum: 2, channelIsPublic: undefined, bitfield: undefined })).toBe(true);
  });
});
