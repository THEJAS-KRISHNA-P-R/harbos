import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  MOTION_EASINGS,
  isSettled,
  prefersReducedMotion,
  rubberband,
  shouldDismiss,
  snapReport,
  springParams,
  stepSpring,
} from '../../src/web/lib/motion.ts';
import { auditTokensFile, checkEasing } from '../../scripts/check-easing.mjs';

describe('HarbourOS smooth motion physics and easing gates', () => {
  it('verifies all shipped linear() spring tokens in tokens.css have <= 0.05px end snap and 0% critical overshoot', () => {
    const tokensPath = path.resolve(process.cwd(), 'src/web/ui/tokens.css');
    const { results, failures } = auditTokensFile(tokensPath);
    assert.equal(failures.length, 0, `Easing audit failures: ${failures.join('; ')}`);
    assert.ok(results.length >= 3, 'Expected at least 3 spring tokens in tokens.css');
    for (const r of results) {
      assert.ok(r.lastStepJumpPx <= 0.05, `${r.token} jump ${r.lastStepJumpPx} > 0.05`);
    }
    // Also verify JS WAAPI mirror constants match the same strict bar
    for (const [key, val] of Object.entries(MOTION_EASINGS)) {
      if (val.startsWith('linear(')) {
        const rep = checkEasing(val, 100);
        assert.ok(rep.lastStepJumpPx <= 0.05, `MOTION_EASINGS.${key} jump ${rep.lastStepJumpPx} > 0.05`);
        if (key === 'springCritical') {
          assert.equal(rep.overshootPct, 0, 'springCritical must have 0% overshoot');
        }
      }
    }
  });

  it('critically damped drag-release spring (zeta=1) preserves release velocity and settles without overshoot', () => {
    const { stiffness, damping } = springParams(22, 1.0);
    let state = { x: 80, v: -0.4 }; // pulled right 80px, flicked slightly back left
    let minX = state.x;
    let frames = 0;
    while (!isSettled(state, 0) && frames < 120) {
      state = stepSpring(state, 0, stiffness, damping, 16.67);
      if (state.x < minX) minX = state.x;
      frames += 1;
    }
    assert.ok(isSettled(state, 0), `Spring should settle within 2s (frames=${frames})`);
    assert.ok(Math.abs(state.x) < 0.05, `Final jump must be < 0.05px, got ${state.x}`);
    assert.ok(minX >= -0.2, `Critically damped spring should not overshoot past 0, got minX=${minX}`);
  });

  it('rubberband is 0 at 0, strictly increasing, and asymptotically bounded below limit', () => {
    assert.equal(rubberband(0, 48), 0);
    assert.equal(rubberband(-10, 48), 0);
    const a = rubberband(20, 48);
    const b = rubberband(80, 48);
    const c = rubberband(400, 48);
    assert.ok(a > 0 && a < b && b < c, 'rubberband must be strictly increasing');
    assert.ok(c < 48, `rubberband must stay strictly below limit (48), got ${c}`);
  });

  it('shouldDismiss triggers on >= 30% / 120px travel or brisk flick past 24px', () => {
    assert.equal(shouldDismiss(130, 0.05, 560), true);
    assert.equal(shouldDismiss(60, 0.05, 560), false);
    assert.equal(shouldDismiss(30, 0.75, 560), true);
    assert.equal(shouldDismiss(18, 0.9, 560), false);
  });

  it('snapReport passes smooth deceleration and flags end-of-animation snaps', () => {
    const smooth = [
      { x: 10, y: 0 },
      { x: 3.5, y: 0 },
      { x: 1.0, y: 0 },
      { x: 0.2, y: 0 },
      { x: 0.0, y: 0 },
    ];
    assert.equal(snapReport(smooth, 4).snap, false);

    const snapped = [
      { x: 10, y: 0 },
      { x: 5.0, y: 0 },
      { x: 2.2, y: 0 },
      { x: 2.0, y: 0 }, // stalled 2px away
      { x: 0.0, y: 0 }, // jumped 2px on hand-off
    ];
    const rep = snapReport(snapped, 4);
    assert.equal(rep.snap, true);
    assert.equal(rep.settleJump, 2);
  });

  it('prefersReducedMotion is SSR-safe in Node', () => {
    assert.equal(prefersReducedMotion(), false);
  });
});
