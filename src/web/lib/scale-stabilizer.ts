/**
 * Pure, framework-agnostic digital weight stabilization engine for dockside scales.
 *
 * Designed for 60fps compositor-friendly UI updates:
 * - Exponential critically-damped interpolation avoids overshoot and layout jitter.
 * - Stability detector tracks live BLE/USB packets (explicit ST/US flags + jitter tolerance)
 *   and increments `lockSeq` only on genuine new crate weight lock-ins so lock pulse
 *   animations fire crisply once per crate without redundant repaints.
 */

export type ScalePhase = 'IDLE' | 'SETTLING' | 'LOCKED';

export type ScaleCaptureOrigin = 'BLE_GATT' | 'USB_SERIAL' | 'SCALE_CAPTURE' | 'TARE_CALC' | 'MANUAL';

export interface ScaleStabilizerState {
  readonly phase: ScalePhase;
  readonly targetGrams: number;
  readonly lastLockedGrams: number | null;
  readonly lockSeq: number;
  readonly stabilityRatio: number; // 0..1 progress bar (scaleX)
  readonly origin: ScaleCaptureOrigin;
  readonly rawFrame: string | null;
  readonly stableStreak: number;
}

export interface FormattedScaleDigits {
  readonly wholeKg: string;
  readonly fracKg: string;
  readonly fullKg: string;
  readonly exactGramsLabel: string;
  readonly avgPerCrateLabel: string;
}

/** Grams difference below which live readings are considered jitter-free. */
export const SCALE_STABILITY_TOLERANCE_GRAMS = 20;

/** Minimum consecutive within-tolerance packets required to auto-lock when frame lacks ST flag. */
export const SCALE_AUTO_LOCK_STREAK = 3;

export function createInitialScaleState(initialKg = 0): ScaleStabilizerState {
  const grams = sanitizeGrams(Math.round(initialKg * 1000));
  return {
    phase: grams > 0 ? 'IDLE' : 'IDLE',
    targetGrams: grams,
    lastLockedGrams: null,
    lockSeq: 0,
    stabilityRatio: grams > 0 ? 1 : 0,
    origin: 'SCALE_CAPTURE',
    rawFrame: null,
    stableStreak: 0,
  };
}

export function sanitizeGrams(grams: number): number {
  if (!Number.isFinite(grams) || grams <= 0) return 0;
  return Math.min(Math.round(grams), 100_000_000); // cap 100 metric tons
}

/**
 * Steps the displayed gram value smoothly toward `targetGrams` using frame-rate-independent
 * exponential smoothing (zero overshoot, deterministic convergence).
 *
 * Returns `{ grams, settled }`. When `settled === true`, the caller MUST stop its
 * requestAnimationFrame loop so idle CPU/GPU usage drops to 0%.
 */
export function stepDisplayedWeightGrams(
  currentGrams: number,
  targetGrams: number,
  dtMs: number,
  tauMs = 58
): { readonly grams: number; readonly settled: boolean } {
  const target = sanitizeGrams(targetGrams);
  const current = Number.isFinite(currentGrams) ? Math.max(0, currentGrams) : 0;
  const diff = target - current;

  if (Math.abs(diff) <= 1) {
    return { grams: target, settled: true };
  }

  const clampedDt = Math.max(1, Math.min(dtMs, 64));
  const alpha = 1 - Math.exp(-clampedDt / Math.max(12, tauMs));
  const next = current + diff * alpha;

  if (Math.abs(target - next) <= 1.5) {
    return { grams: target, settled: true };
  }

  return { grams: Math.round(next), settled: false };
}

/**
 * Generates deterministic transient settle waypoints for single-shot scale capture
 * (e.g. "Read Digital Scale" or Tare Calculator apply) so the operator sees a brief,
 * realistic load-cell settle before locking cleanly onto the exact crate weight.
 */
export function computeSettleStartGrams(currentGrams: number, targetGrams: number): number {
  const target = sanitizeGrams(targetGrams);
  const current = sanitizeGrams(currentGrams);
  if (target <= 0) return 0;
  // If already at or very close to the target weight, dip slightly (~3.2%) to show a crisp re-weigh settle
  if (Math.abs(target - current) <= Math.max(50, Math.round(target * 0.005))) {
    return Math.max(0, Math.round(target * 0.968));
  }
  return current;
}

/**
 * Pure state transition when a live hardware scale packet arrives (BLE GATT / USB RS-232).
 */
export function ingestHardwareScalePacket(
  prev: ScaleStabilizerState,
  packet: {
    readonly weightGrams: number;
    readonly stable: boolean;
    readonly source: 'BLE_GATT' | 'USB_SERIAL';
    readonly rawFrame: string;
  }
): ScaleStabilizerState {
  const grams = sanitizeGrams(packet.weightGrams);
  const withinTolerance =
    prev.targetGrams > 0 && Math.abs(grams - prev.targetGrams) <= SCALE_STABILITY_TOLERANCE_GRAMS;

  const nextStreak = withinTolerance
    ? Math.min(SCALE_AUTO_LOCK_STREAK, prev.stableStreak + 1)
    : packet.stable
      ? SCALE_AUTO_LOCK_STREAK
      : 1;

  const isNowStable = grams > 0 && (packet.stable || nextStreak >= SCALE_AUTO_LOCK_STREAK);

  if (isNowStable) {
    const isGenuineNewLock =
      prev.phase !== 'LOCKED' ||
      prev.lastLockedGrams === null ||
      Math.abs(grams - prev.lastLockedGrams) > SCALE_STABILITY_TOLERANCE_GRAMS;

    return {
      phase: 'LOCKED',
      targetGrams: grams,
      lastLockedGrams: grams,
      lockSeq: isGenuineNewLock ? prev.lockSeq + 1 : prev.lockSeq,
      stabilityRatio: 1,
      origin: packet.source,
      rawFrame: packet.rawFrame,
      stableStreak: SCALE_AUTO_LOCK_STREAK,
    };
  }

  return {
    phase: 'SETTLING',
    targetGrams: grams,
    lastLockedGrams: prev.lastLockedGrams,
    lockSeq: prev.lockSeq,
    stabilityRatio: Math.min(0.85, Math.max(0.22, nextStreak / SCALE_AUTO_LOCK_STREAK)),
    origin: packet.source,
    rawFrame: packet.rawFrame,
    stableStreak: nextStreak,
  };
}

/**
 * Pure state transition for explicit scale capture / tare application / manual edit.
 * Enters SETTLING first when `animateSettle` is true; caller then invokes `completeWeightLock`
 * once the display reaches the target weight.
 */
export function beginWeightSettle(
  prev: ScaleStabilizerState,
  gramsInput: number,
  origin: ScaleCaptureOrigin,
  rawFrame: string | null = null
): ScaleStabilizerState {
  const grams = sanitizeGrams(gramsInput);
  if (grams <= 0) {
    return {
      ...prev,
      phase: 'IDLE',
      targetGrams: 0,
      stabilityRatio: 0,
      origin,
      rawFrame,
      stableStreak: 0,
    };
  }
  return {
    phase: 'SETTLING',
    targetGrams: grams,
    lastLockedGrams: prev.lastLockedGrams,
    lockSeq: prev.lockSeq,
    stabilityRatio: 0.45,
    origin,
    rawFrame,
    stableStreak: 1,
  };
}

/**
 * Commits the stabilized lock-in state and bumps `lockSeq` to fire the one-shot pulse ring.
 */
export function commitWeightLock(
  prev: ScaleStabilizerState,
  gramsOverride?: number
): ScaleStabilizerState {
  const grams = sanitizeGrams(gramsOverride ?? prev.targetGrams);
  if (grams <= 0) {
    return {
      ...prev,
      phase: 'IDLE',
      targetGrams: 0,
      stabilityRatio: 0,
      stableStreak: 0,
    };
  }
  return {
    ...prev,
    phase: 'LOCKED',
    targetGrams: grams,
    lastLockedGrams: grams,
    lockSeq: prev.lockSeq + 1,
    stabilityRatio: 1,
    stableStreak: SCALE_AUTO_LOCK_STREAK,
  };
}

/**
 * Formats gram weight into fixed-width integer + 3-decimal fractional parts for zero-jitter
 * tabular digital instrument rendering.
 */
export function formatDigitalScaleDigits(
  gramsInput: number,
  boxesInput: number
): FormattedScaleDigits {
  const grams = sanitizeGrams(gramsInput);
  const wholeKgNum = Math.floor(grams / 1000);
  const remGrams = grams % 1000;
  const wholeKg = String(wholeKgNum);
  const fracKg = `.${String(remGrams).padStart(3, '0')}`;
  const safeBoxes = Math.max(1, Math.round(Number.isFinite(boxesInput) ? boxesInput : 1));
  const avgKg = grams / 1000 / safeBoxes;

  return {
    wholeKg,
    fracKg,
    fullKg: `${wholeKg}${fracKg}`,
    exactGramsLabel: `${grams.toLocaleString('en-IN')} g`,
    avgPerCrateLabel: `${avgKg.toFixed(2)} kg / crate`,
  };
}
