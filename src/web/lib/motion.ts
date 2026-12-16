/**
 * HarbourOS Motion Physics & Verification Helpers
 * Zero-dependency, compositor-first helpers matching the UI Principles + Smooth Motion contract:
 * - Drag-release spring that preserves finger velocity (S4)
 * - Edge rubber-banding & dismiss gesture threshold (B4/B5)
 * - Last-frame snap detector (Part C / S1-S8)
 * - Call-time prefers-reduced-motion check (B7 / SSR-safe)
 * - WAAPI literal easing mirrors (B8: var(--x) is not resolved by el.animate)
 */

export const MOTION_DURATIONS = {
  press: 90,
  fast: 150,
  base: 220,
  slow: 360,
  drawerEnter: 560,
  tabIndicator: 540,
} as const;

export const MOTION_EASINGS = {
  out: 'cubic-bezier(0.16, 1, 0.3, 1)',
  in: 'cubic-bezier(0.4, 0, 1, 1)',
  inOut: 'cubic-bezier(0.65, 0, 0.35, 1)',
  slide: 'cubic-bezier(0.32, 0.72, 0, 1)',
  springCritical:
    'linear(0, 0.033, 0.1103, 0.2079, 0.3114, 0.4118, 0.5045, 0.5871, 0.6591, 0.7206, 0.7725, 0.8157, 0.8515, 0.8808, 0.9047, 0.924, 0.9396, 0.9521, 0.9621, 0.9701, 0.9765, 0.9815, 0.9855, 0.9886, 0.9911, 0.993, 0.9946, 0.9958, 0.9967, 0.9974, 0.998, 0.9984, 0.9988, 0.9991, 0.9993, 0.9994, 0.9996, 0.9997, 0.9997, 1)',
  springSnappy:
    'linear(0, 0.0238, 0.0834, 0.1644, 0.2562, 0.3512, 0.444, 0.5313, 0.611, 0.682, 0.7439, 0.7971, 0.8419, 0.8791, 0.9095, 0.934, 0.9535, 0.9686, 0.9802, 0.9889, 0.9953, 0.9997, 1.0028, 1.0047, 1.0058, 1.0062, 1.0063, 1.006, 1.0056, 1.005, 1.0044, 1.0038, 1.0033, 1.0027, 1.0023, 1.0018, 1.0015, 1.0012, 1.0009, 1.0007, 1.0005, 1.0004, 1.0003, 1)',
  springSoft:
    'linear(0, 0.022, 0.0792, 0.1597, 0.254, 0.3545, 0.4553, 0.552, 0.6418, 0.7226, 0.7936, 0.8543, 0.905, 0.9461, 0.9785, 1.0032, 1.0212, 1.0335, 1.0412, 1.045, 1.046, 1.0447, 1.042, 1.0382, 1.0338, 1.0291, 1.0245, 1.0201, 1.016, 1.0124, 1.0091, 1.0064, 1.0041, 1.0023, 1.0008, 0.9997, 0.9989, 0.9984, 0.9981, 0.9979, 0.9979, 0.998, 0.9981, 0.9983, 0.9985, 0.9987, 0.9989, 0.9991, 0.9993, 0.9994, 0.9996, 0.9997, 0.9998, 0.9999, 1, 1)',
} as const;

export interface SpringState {
  x: number;
  v: number;
}

export interface SpringConstants {
  stiffness: number;
  damping: number;
}

/**
 * Compute stiffness & damping from natural angular frequency (rad/s) and damping ratio zeta.
 * Units: px and ms. Use zeta = 1 for critically damped edge-anchored sheets/drawers (0% overshoot).
 */
export function springParams(omegaPerSec: number, zeta: number): SpringConstants {
  const w = omegaPerSec / 1000;
  return {
    stiffness: w * w,
    damping: 2 * zeta * w,
  };
}

/**
 * Sub-stepped semi-implicit Euler spring integration (<= 4ms sub-steps for numerical stability).
 * Units: x in px, v in px/ms, dtMs in ms.
 */
export function stepSpring(
  state: SpringState,
  target: number,
  stiffness: number,
  damping: number,
  dtMs: number
): SpringState {
  let { x, v } = state;
  const clampedDt = Math.max(0, Math.min(dtMs, 32));
  const steps = Math.max(1, Math.ceil(clampedDt / 4));
  const h = clampedDt / steps;
  for (let i = 0; i < steps; i += 1) {
    const a = -stiffness * (x - target) - damping * v;
    v += a * h;
    x += v * h;
  }
  return { x, v };
}

/**
 * Returns true once position and velocity are within sub-pixel settle tolerances (<= 0.05px).
 */
export function isSettled(
  state: SpringState,
  target: number,
  eps = 0.05,
  veps = 0.002
): boolean {
  return Math.abs(state.x - target) < eps && Math.abs(state.v) < veps;
}

/**
 * Asymptotic rubber-banding for over-drag past an edge.
 * Strictly increasing, equals 0 at distance <= 0, never reaches limit.
 */
export function rubberband(distance: number, limit: number, k = 0.55): number {
  if (distance <= 0 || limit <= 0) return 0;
  return (1 - 1 / ((distance * k) / limit + 1)) * limit;
}

/**
 * Decide whether a dragged sheet/drawer should dismiss based on travel distance and release velocity.
 * Units: displacement in px, velocity in px/ms, dimension in px.
 */
export function shouldDismiss(
  displacementPx: number,
  velocityPxPerMs: number,
  dimensionPx: number
): boolean {
  return (
    displacementPx > Math.min(120, dimensionPx * 0.3) ||
    (velocityPxPerMs > 0.5 && displacementPx > 24)
  );
}

export interface FramePoint {
  x: number;
  y: number;
}

export interface SnapReportResult {
  lastAnimStep: number;
  settleJump: number;
  snap: boolean;
}

/**
 * Detect end-of-animation discontinuities by comparing the final animated frame step
 * against the hand-off jump to the settled resting frame.
 */
export function snapReport(
  positions: ReadonlyArray<FramePoint>,
  finishIndex: number
): SnapReportResult {
  if (finishIndex < 2 || finishIndex >= positions.length) {
    return { lastAnimStep: 0, settleJump: 0, snap: false };
  }
  const pPrev = positions[finishIndex - 2];
  const pEnd = positions[finishIndex - 1];
  const pRest = positions[finishIndex];
  if (!pPrev || !pEnd || !pRest) {
    return { lastAnimStep: 0, settleJump: 0, snap: false };
  }
  const dist = (a: FramePoint, b: FramePoint): number => Math.hypot(b.x - a.x, b.y - a.y);
  const lastAnimStep = dist(pPrev, pEnd);
  const settleJump = dist(pEnd, pRest);
  return {
    lastAnimStep: +lastAnimStep.toFixed(3),
    settleJump: +settleJump.toFixed(3),
    snap: settleJump - lastAnimStep > 0.5,
  };
}

/**
 * Call-time reduced motion check (SSR-safe, never cached at module load per Part B7).
 */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Trigger a subtle WAAPI confirmation pulse on an element after an action succeeds (Part B5 & S2).
 * Never uses fill: 'forwards' so the resting CSS state always owns the final frame.
 */
export function triggerConfirmPulse(el: HTMLElement | null): void {
  if (!el || typeof el.animate !== 'function') return;
  if (prefersReducedMotion()) return;
  el.animate(
    [
      { transform: 'scale(1)' },
      { transform: 'scale(0.96)', offset: 0.28 },
      { transform: 'scale(1.03)', offset: 0.65 },
      { transform: 'scale(1)' },
    ],
    {
      duration: 420,
      easing: MOTION_EASINGS.out,
    }
  );
}
