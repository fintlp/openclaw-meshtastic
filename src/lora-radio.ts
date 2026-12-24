import { loraTimeOnAirMs, type LoraRadio } from "./airtime.js";

/**
 * Meshtastic radio settings for airtime accounting.
 *
 * Presets from the Meshtastic firmware (RadioInterface.cpp, sub-GHz values):
 * bandwidth kHz / spreading factor / coding rate denominator. Meshtastic uses
 * a 16-symbol preamble.
 */
const MESHTASTIC_PREAMBLE_SYMBOLS = 16;

const PRESETS: Record<number, [bwKhz: number, sf: number, cr: number]> = {
  0: [250, 11, 5], // LONG_FAST
  1: [125, 12, 8], // LONG_SLOW
  2: [62.5, 12, 8], // VERY_LONG_SLOW (deprecated)
  3: [250, 10, 5], // MEDIUM_SLOW
  4: [250, 9, 5], // MEDIUM_FAST
  5: [250, 8, 5], // SHORT_SLOW
  6: [250, 7, 5], // SHORT_FAST
  7: [125, 11, 8], // LONG_MODERATE
  8: [500, 7, 5], // SHORT_TURBO
};

/** What the firmware and the apps show as the name of an unnamed channel (DisplayFormatters.cpp). */
const PRESET_NAMES: Record<number, string> = {
  0: "LongFast",
  1: "LongSlow",
  3: "MediumSlow",
  4: "MediumFast",
  5: "ShortSlow",
  6: "ShortFast",
  7: "LongMod",
  8: "ShortTurbo",
  9: "LongTurbo",
  10: "LiteFast",
  11: "LiteSlow",
  12: "NarrowFast",
  13: "NarrowSlow",
  14: "TinyFast",
  15: "TinySlow",
  16: "MediumTurbo",
};

/** Firmware shorthand for fractional custom bandwidths (kHz). */
const CUSTOM_BANDWIDTH_KHZ: Record<number, number> = {
  31: 31.25,
  62: 62.5,
  203: 203.125,
  406: 406.25,
  812: 812.5,
  1625: 1625,
};

/** LONG_FAST, the firmware default, used until the node reports its settings. */
export const MESHTASTIC_FALLBACK_RADIO: LoraRadio = {
  bandwidthHz: 250_000,
  spreadingFactor: 11,
  codingRate: 5,
  preambleSymbols: MESHTASTIC_PREAMBLE_SYMBOLS,
};

/**
 * Bytes on air around the text of one packet, conservative: 16-byte packet
 * header, the Data protobuf wrapper (portnum, payload length, reply id,
 * bitfield) and 12 bytes of PKI overhead for an encrypted DM.
 */
export const MESHTASTIC_PACKET_OVERHEAD_BYTES = 40;
/** Firmware maximum LoRa packet. */
export const MESHTASTIC_MAX_PACKET_BYTES = 255;

type LoraConfigLike = {
  usePreset?: boolean;
  modemPreset?: number;
  bandwidth?: number;
  spreadFactor?: number;
  codingRate?: number;
};

/** Map a Meshtastic LoRaConfig to radio settings, or undefined if it is unusable. */
export function meshtasticRadioFromLoraConfig(cfg: LoraConfigLike | undefined): LoraRadio | undefined {
  if (!cfg) {
    return undefined;
  }
  if (cfg.usePreset !== false) {
    const preset = PRESETS[cfg.modemPreset ?? 0];
    if (!preset) {
      return undefined;
    }
    return {
      bandwidthHz: preset[0] * 1000,
      spreadingFactor: preset[1],
      codingRate: preset[2],
      preambleSymbols: MESHTASTIC_PREAMBLE_SYMBOLS,
    };
  }
  const bwKhz = CUSTOM_BANDWIDTH_KHZ[cfg.bandwidth ?? 0] ?? cfg.bandwidth;
  if (!bwKhz || !cfg.spreadFactor || !cfg.codingRate) {
    return undefined;
  }
  return {
    bandwidthHz: bwKhz * 1000,
    spreadingFactor: cfg.spreadFactor,
    codingRate: cfg.codingRate,
    preambleSymbols: MESHTASTIC_PREAMBLE_SYMBOLS,
  };
}

/** The preset's name as the firmware shows it, "Custom" without a preset, undefined for a preset that is not known here. */
export function meshtasticPresetName(cfg: LoraConfigLike | undefined): string | undefined {
  if (!cfg) {
    return undefined;
  }
  return cfg.usePreset === false ? "Custom" : PRESET_NAMES[cfg.modemPreset ?? 0];
}

/** Time on air of one packet carrying textBytes of text. */
export function meshtasticPacketMs(textBytes: number, radio: LoraRadio): number {
  const bytes = Math.min(MESHTASTIC_MAX_PACKET_BYTES, textBytes + MESHTASTIC_PACKET_OVERHEAD_BYTES);
  return loraTimeOnAirMs(bytes, radio);
}
