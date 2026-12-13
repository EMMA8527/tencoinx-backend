export const KYC_ID_TYPES = {
  BVN: 'BVN',
  NIN: 'NIN',
  INTERNATIONAL_PASSPORT: 'INTERNATIONAL_PASSPORT',
  DRIVERS_LICENSE: 'DRIVERS_LICENSE',
  VOTERS_CARD: 'VOTERS_CARD',
} as const;

/**
 * A percentage threshold from the environment. Anything that is not a plain number within [min, 100] falls back to the
 * default: an empty or mistyped value must never lower the bar (Number('') is 0, which would approve every score).
 */
function thresholdFromEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name]?.trim() ?? '';
  if (!/^\d+(\.\d+)?$/.test(raw)) return fallback;
  const value = Number(raw);
  return value >= min && value <= 100 ? value : fallback;
}

/** Minimum liveness score (0-100) required when Dojah reports one. Default 50. */
export function getLivenessThreshold(): number {
  return thresholdFromEnv('DOJAH_LIVENESS_THRESHOLD', 50, 1);
}

/** Minimum selfie-to-ID match confidence (0-100). Default 90; never below 50, Dojah's own floor for its threshold. */
export function getSelfieMatchThreshold(): number {
  return thresholdFromEnv('DOJAH_SELFIE_MATCH_THRESHOLD', 90, 50);
}
