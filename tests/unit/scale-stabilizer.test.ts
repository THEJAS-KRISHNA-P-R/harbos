import test from 'node:test';
import assert from 'node:assert/strict';
import {
  beginWeightSettle,
  commitWeightLock,
  computeSettleStartGrams,
  createInitialScaleState,
  formatDigitalScaleDigits,
  ingestHardwareScalePacket,
  stepDisplayedWeightGrams,
} from '../../src/web/lib/scale-stabilizer.ts';

test('stepDisplayedWeightGrams converges monotonically without overshoot and terminates cleanly', () => {
  let current = 0;
  const target = 150_000;
  let steps = 0;
  let settled = false;

  while (!settled && steps < 120) {
    const res = stepDisplayedWeightGrams(current, target, 16, 55);
    assert.ok(res.grams >= current, 'must move monotonically upward');
    assert.ok(res.grams <= target, 'must never overshoot target weight');
    current = res.grams;
    settled = res.settled;
    steps++;
  }

  assert.equal(settled, true, 'must self-terminate so idle rAF drops to 0% CPU');
  assert.equal(current, target);
  assert.ok(steps >= 4 && steps <= 60, `expected smooth convergence in 4..60 frames, got ${steps}`);
});

test('stepDisplayedWeightGrams handles downward transitions and invalid inputs safely', () => {
  const down = stepDisplayedWeightGrams(200_000, 125_000, 16, 55);
  assert.ok(down.grams < 200_000 && down.grams > 125_000);
  assert.equal(down.settled, false);

  const clamped = stepDisplayedWeightGrams(Number.NaN, -500, 16);
  assert.equal(clamped.grams, 0);
  assert.equal(clamped.settled, true);
});

test('ingestHardwareScalePacket transitions SETTLING -> LOCKED and avoids redundant lock pulses', () => {
  let state = createInitialScaleState(0);

  // Unstable motion packet enters SETTLING without bumping lockSeq
  state = ingestHardwareScalePacket(state, {
    weightGrams: 148_200,
    stable: false,
    source: 'USB_SERIAL',
    rawFrame: 'US,GS,+0148.20kg',
  });
  assert.equal(state.phase, 'SETTLING');
  assert.equal(state.lockSeq, 0);
  assert.ok(state.stabilityRatio > 0 && state.stabilityRatio < 1);

  // Explicit stable packet locks in and increments lockSeq once
  state = ingestHardwareScalePacket(state, {
    weightGrams: 150_000,
    stable: true,
    source: 'USB_SERIAL',
    rawFrame: 'ST,GS,+0150.00kg',
  });
  assert.equal(state.phase, 'LOCKED');
  assert.equal(state.lockSeq, 1);
  assert.equal(state.lastLockedGrams, 150_000);
  assert.equal(state.stabilityRatio, 1);

  // Repeated stable packet within ±20g jitter MUST NOT re-trigger pulse (lockSeq stays 1)
  state = ingestHardwareScalePacket(state, {
    weightGrams: 150_010,
    stable: true,
    source: 'USB_SERIAL',
    rawFrame: 'ST,GS,+0150.01kg',
  });
  assert.equal(state.phase, 'LOCKED');
  assert.equal(state.lockSeq, 1);

  // New crate with significantly different weight triggers a fresh lock pulse (lockSeq -> 2)
  state = ingestHardwareScalePacket(state, {
    weightGrams: 175_500,
    stable: true,
    source: 'BLE_GATT',
    rawFrame: 'GATT:0x2A9D',
  });
  assert.equal(state.phase, 'LOCKED');
  assert.equal(state.lockSeq, 2);
  assert.equal(state.origin, 'BLE_GATT');
});

test('ingestHardwareScalePacket auto-locks after 3 consecutive jitter-free packets', () => {
  let state = createInitialScaleState(0);
  for (let i = 0; i < 2; i++) {
    state = ingestHardwareScalePacket(state, {
      weightGrams: 64_500 + i * 5,
      stable: false,
      source: 'USB_SERIAL',
      rawFrame: 'US,GS,+0064.50kg',
    });
    assert.equal(state.phase, 'SETTLING');
  }
  state = ingestHardwareScalePacket(state, {
    weightGrams: 64_505,
    stable: false,
    source: 'USB_SERIAL',
    rawFrame: 'US,GS,+0064.51kg',
  });
  assert.equal(state.phase, 'LOCKED');
  assert.equal(state.lockSeq, 1);
});

test('beginWeightSettle and commitWeightLock drive deterministic single-shot captures', () => {
  let state = createInitialScaleState(150);
  state = beginWeightSettle(state, 200_000, 'SCALE_CAPTURE', 'ST,NT,+0200.000kg');
  assert.equal(state.phase, 'SETTLING');
  assert.equal(state.targetGrams, 200_000);
  assert.equal(state.lockSeq, 0);

  state = commitWeightLock(state);
  assert.equal(state.phase, 'LOCKED');
  assert.equal(state.lockSeq, 1);
  assert.equal(state.lastLockedGrams, 200_000);

  // Re-weighing identical target produces a subtle dip start for visible settle confirmation
  const dipStart = computeSettleStartGrams(200_000, 200_000);
  assert.ok(dipStart < 200_000 && dipStart > 190_000);
});

test('formatDigitalScaleDigits returns fixed 3-decimal tabular output and crate average', () => {
  const fmt = formatDigitalScaleDigits(150_250, 6);
  assert.equal(fmt.wholeKg, '150');
  assert.equal(fmt.fracKg, '.250');
  assert.equal(fmt.fullKg, '150.250');
  assert.equal(fmt.exactGramsLabel, '1,50,250 g');
  assert.equal(fmt.avgPerCrateLabel, '25.04 kg / crate');
});
