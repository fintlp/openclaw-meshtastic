/** Default outbound chunk size in UTF-8 bytes. */
const DEFAULT_CHUNK_LIMIT = 200;

/** Hard payload cap for one text part: DATA_PAYLOAD_LEN(233) − PKC overhead(12). */
export const MESHTASTIC_TEXT_PAYLOAD_LIMIT = 221;

let clampWarned = false;

/**
 * Effective chunk limit in UTF-8 bytes. The schema still accepts 40..500 so
 * existing configs keep validating, but anything above the radio cap is
 * clamped (and logged once per process).
 */
export function resolveChunkLimitBytes(configured?: number): number {
  const requested = configured ?? DEFAULT_CHUNK_LIMIT;
  if (requested > MESHTASTIC_TEXT_PAYLOAD_LIMIT) {
    if (!clampWarned) {
      clampWarned = true;
      console.warn(
        "[meshtastic] textChunkLimit " +
          String(requested) +
          " exceeds the radio payload cap; clamping to " +
          String(MESHTASTIC_TEXT_PAYLOAD_LIMIT) +
          " bytes",
      );
    }
    return MESHTASTIC_TEXT_PAYLOAD_LIMIT;
  }
  return requested;
}
