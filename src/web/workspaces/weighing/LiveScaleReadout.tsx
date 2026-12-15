import React, { useEffect, useRef } from 'react';
import { Activity, CheckCircle2, Lock, RotateCcw, Scale } from 'lucide-react';
import {
  computeSettleStartGrams,
  formatDigitalScaleDigits,
  stepDisplayedWeightGrams,
  type ScaleCaptureOrigin,
  type ScalePhase,
} from '@web/lib/scale-stabilizer.ts';

export interface LiveScaleReadoutProps {
  readonly targetGrams: number;
  readonly boxes: number;
  readonly phase: ScalePhase;
  readonly lockSeq: number;
  readonly stabilityRatio: number;
  readonly origin: ScaleCaptureOrigin;
  readonly deviceName: string | null;
  readonly rawFrame: string | null;
  readonly settleTriggerSeq: number;
  readonly onSettleComplete?: () => void;
  readonly onCaptureWeight: () => void;
  readonly onZeroScale: () => void;
}

const ORIGIN_LABELS: Record<ScaleCaptureOrigin, string> = {
  BLE_GATT: 'Bluetooth GATT',
  USB_SERIAL: 'USB RS-232',
  SCALE_CAPTURE: 'Dock Indicator',
  TARE_CALC: 'Tare Calculator',
  MANUAL: 'Manual Entry',
};

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * High-precision maritime digital scale readout.
 *
 * Performance architecture:
 * - Zero 60Hz React state updates: rolling digits mutate dedicated `textContent` refs inside
 *   a self-terminating `requestAnimationFrame` loop that immediately cancels once settled (0% idle CPU).
 * - Compositor-only pulse & settle CSS keyframes (`transform` and `opacity` only, isolated via `contain`).
 * - Respects `prefers-reduced-motion` by snapping directly to the exact target weight.
 */
export const LiveScaleReadout: React.FC<LiveScaleReadoutProps> = React.memo(
  ({
    targetGrams,
    boxes,
    phase,
    lockSeq,
    stabilityRatio,
    origin,
    deviceName,
    rawFrame,
    settleTriggerSeq,
    onSettleComplete,
    onCaptureWeight,
    onZeroScale,
  }) => {
    const wholeKgRef = useRef<HTMLSpanElement | null>(null);
    const fracKgRef = useRef<HTMLSpanElement | null>(null);
    const exactGramsRef = useRef<HTMLSpanElement | null>(null);
    const avgCrateRef = useRef<HTMLSpanElement | null>(null);

    const displayedGramsRef = useRef<number>(Math.max(0, Math.round(targetGrams)));
    const rafIdRef = useRef<number | null>(null);
    const lastSettleSeqRef = useRef<number>(settleTriggerSeq);
    const onSettleCompleteRef = useRef(onSettleComplete);
    onSettleCompleteRef.current = onSettleComplete;

    const initialFmt = formatDigitalScaleDigits(displayedGramsRef.current, boxes);

    useEffect(() => {
      const writeDigitsToDom = (grams: number): void => {
        const fmt = formatDigitalScaleDigits(grams, boxes);
        if (wholeKgRef.current) wholeKgRef.current.textContent = fmt.wholeKg;
        if (fracKgRef.current) fracKgRef.current.textContent = fmt.fracKg;
        if (exactGramsRef.current) exactGramsRef.current.textContent = fmt.exactGramsLabel;
        if (avgCrateRef.current) avgCrateRef.current.textContent = fmt.avgPerCrateLabel;
      };

      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }

      const safeTarget = Math.max(0, Math.round(targetGrams));
      const isFreshSettleTrigger = settleTriggerSeq !== lastSettleSeqRef.current;
      lastSettleSeqRef.current = settleTriggerSeq;

      // Reduced motion: snap immediately and commit lock without running an rAF loop
      if (prefersReducedMotion()) {
        displayedGramsRef.current = safeTarget;
        writeDigitsToDom(safeTarget);
        if (phase === 'SETTLING' && onSettleCompleteRef.current) {
          onSettleCompleteRef.current();
        }
        return;
      }

      if (isFreshSettleTrigger && phase === 'SETTLING') {
        displayedGramsRef.current = computeSettleStartGrams(displayedGramsRef.current, safeTarget);
        writeDigitsToDom(displayedGramsRef.current);
      }

      if (Math.abs(safeTarget - displayedGramsRef.current) <= 1) {
        displayedGramsRef.current = safeTarget;
        writeDigitsToDom(safeTarget);
        if (phase === 'SETTLING' && onSettleCompleteRef.current) {
          onSettleCompleteRef.current();
        }
        return;
      }

      let prevTs = performance.now();
      const tauMs = phase === 'SETTLING' ? 56 : 42;

      const tick = (now: number): void => {
        const dt = now - prevTs;
        prevTs = now;

        const step = stepDisplayedWeightGrams(displayedGramsRef.current, safeTarget, dt, tauMs);
        displayedGramsRef.current = step.grams;
        writeDigitsToDom(step.grams);

        if (step.settled) {
          rafIdRef.current = null;
          if (phase === 'SETTLING' && onSettleCompleteRef.current) {
            onSettleCompleteRef.current();
          }
          return;
        }
        rafIdRef.current = requestAnimationFrame(tick);
      };

      rafIdRef.current = requestAnimationFrame(tick);

      return () => {
        if (rafIdRef.current !== null) {
          cancelAnimationFrame(rafIdRef.current);
          rafIdRef.current = null;
        }
      };
    }, [targetGrams, boxes, phase, settleTriggerSeq]);

    const isLocked = phase === 'LOCKED';
    const isSettling = phase === 'SETTLING';
    const clampedBar = Math.max(0, Math.min(1, isLocked ? 1 : stabilityRatio));
    const pulseSlot = lockSeq % 2 === 1 ? 'a' : 'b';
    const barScaleClass =
      clampedBar <= 0.01
        ? 'scale-x-0'
        : clampedBar < 0.45
          ? 'scale-x-[0.33]'
          : clampedBar < 0.72
            ? 'scale-x-[0.66]'
            : clampedBar < 0.99
              ? 'scale-x-[0.85]'
              : 'scale-x-100';

    return (
      <section
        aria-label="Live digital scale readout"
        data-testid="live-scale-readout"
        data-scale-phase={phase}
        data-lock-seq={lockSeq}
        className={`scale-instrument-shell relative rounded-[var(--radius-panel)] bg-[var(--navy-950)] text-[var(--hero-fg)] border transition-colors duration-200 px-4 py-3.5 sm:px-5 sm:py-4 ${
          isLocked
            ? 'border-[var(--status-ok-live)]/70'
            : isSettling
              ? 'border-[var(--amber-500)]/70'
              : 'border-[var(--navy-700)]'
        }`}
      >
        {/* One-shot GPU-composited expanding pulse ring on crate lock-in (zero DOM remounts via A/B keyframes) */}
        <span
          aria-hidden="true"
          data-testid="scale-lock-pulse-ring"
          className={`absolute -inset-0.5 rounded-[var(--radius-panel)] border-2 border-[var(--status-ok-live)] ${
            lockSeq > 0 && isLocked
              ? pulseSlot === 'a'
                ? 'scale-lock-ring-a'
                : 'scale-lock-ring-b'
              : 'opacity-0 pointer-events-none'
          }`}
        />

        {/* Inner surface clipped layer for specular lock wash & settling sweep */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-[var(--radius-panel)]"
        >
          <div
            className={`absolute inset-0 bg-gradient-to-r from-transparent via-[var(--status-ok-live)] to-transparent ${
              lockSeq > 0 && isLocked
                ? pulseSlot === 'a'
                  ? 'scale-lock-wash-a'
                  : 'scale-lock-wash-b'
                : 'opacity-0'
            }`}
          />
          {isSettling && (
            <div className="scale-settling-sweep absolute inset-0 bg-gradient-to-r from-transparent via-[var(--hero-amber)]/15 to-transparent" />
          )}
        </div>

        {/* Content layer */}
        <div className="relative flex flex-col gap-3">
          {/* Top instrument strip: explicit status text (never hue-only) + quiet metadata */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 min-w-0">
              {isLocked ? (
                <Lock className="w-3.5 h-3.5 text-[var(--status-ok-live)] shrink-0" />
              ) : isSettling ? (
                <Activity className="w-3.5 h-3.5 text-[var(--hero-amber)] shrink-0" />
              ) : (
                <Scale className="w-3.5 h-3.5 text-[var(--hero-ink-soft)] shrink-0" />
              )}
              <span
                data-testid="scale-status-label"
                className={`font-semibold tracking-tight ${
                  isLocked
                    ? 'text-[var(--status-ok-live)]'
                    : isSettling
                      ? 'text-[var(--hero-amber)]'
                      : 'text-[var(--hero-ink-sub)]'
                }`}
              >
                {isLocked ? 'Weight Locked' : isSettling ? 'Stabilizing…' : 'Scale Ready'}
              </span>
              <span aria-hidden="true" className="text-[var(--navy-400)]">
                ·
              </span>
              <span className="text-[var(--hero-ink-soft)] truncate">
                {deviceName ? `${deviceName} (${ORIGIN_LABELS[origin]})` : ORIGIN_LABELS[origin]}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {rawFrame && (
                <span className="hidden md:inline font-mono-code text-[11px] text-[var(--hero-ink-soft)]">
                  {rawFrame}
                </span>
              )}
              <button
                type="button"
                data-testid="scale-readout-capture-btn"
                onClick={onCaptureWeight}
                className="inline-flex items-center gap-1.5 h-8 px-3 rounded-[var(--radius-control)] bg-[var(--navy-700)] hover:bg-[var(--navy-600)] text-[var(--hero-fg)] text-xs font-semibold border border-[var(--navy-500)] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <CheckCircle2 className="w-3.5 h-3.5 text-[var(--status-ok-live)]" />
                Lock Crate Weight
              </button>
              <button
                type="button"
                data-testid="scale-readout-zero-btn"
                onClick={onZeroScale}
                aria-label="Zero scale readout"
                className="inline-flex items-center gap-1 h-8 px-2.5 rounded-[var(--radius-control)] bg-[var(--navy-900)] hover:bg-[var(--navy-800)] text-[var(--hero-ink-sub)] text-xs font-medium border border-[var(--navy-700)] transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                Zero
              </button>
            </div>
          </div>

          {/* Primary digital tabular weight readout (never remounted) */}
          <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
            <div
              aria-live="polite"
              aria-atomic="true"
              className={`flex items-baseline font-mono-code tabular-nums leading-none tracking-tight ${
                lockSeq > 0 && isLocked
                  ? pulseSlot === 'a'
                    ? 'scale-digit-pop-a'
                    : 'scale-digit-pop-b'
                  : ''
              }`}
            >
              <span
                ref={wholeKgRef}
                data-testid="scale-digits-whole"
                className="text-[36px] sm:text-[44px] font-bold text-[var(--hero-fg)]"
              >
                {initialFmt.wholeKg}
              </span>
              <span
                ref={fracKgRef}
                data-testid="scale-digits-frac"
                className={`text-[24px] sm:text-[28px] font-semibold ${
                  isLocked ? 'text-[var(--status-ok-live)]' : 'text-[var(--hero-ink-soft)]'
                }`}
              >
                {initialFmt.fracKg}
              </span>
              <span className="text-sm sm:text-base font-semibold text-[var(--hero-ink-soft)] ml-2">
                kg
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono-code tabular-nums text-[var(--hero-ink-sub)]">
              <span ref={exactGramsRef} data-testid="scale-exact-grams">
                {initialFmt.exactGramsLabel}
              </span>
              <span aria-hidden="true" className="text-[var(--navy-400)]">
                ·
              </span>
              <span ref={avgCrateRef} data-testid="scale-avg-per-crate">
                {initialFmt.avgPerCrateLabel}
              </span>
              <span aria-hidden="true" className="text-[var(--navy-400)]">
                ·
              </span>
              <span>
                {Math.max(1, boxes)} {Math.max(1, boxes) === 1 ? 'crate' : 'crates'}
              </span>
            </div>
          </div>

          {/* Compositor-only stability bar (scaleX transform only) */}
          <div className="h-1 w-full rounded-[var(--radius-pill)] bg-[var(--navy-800)] overflow-hidden">
            <div
              data-testid="scale-stability-bar"
              className={`scale-stability-bar-fill h-full w-full rounded-[var(--radius-pill)] ${barScaleClass} ${
                isLocked
                  ? 'bg-[var(--status-ok-live)]'
                  : isSettling
                    ? 'bg-[var(--hero-amber)]'
                    : 'bg-[var(--navy-500)]'
              }`}
            />
          </div>
        </div>
      </section>
    );
  }
);

LiveScaleReadout.displayName = 'LiveScaleReadout';
