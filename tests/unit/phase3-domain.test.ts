import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addBusinessDateDays,
  businessDate,
  businessDateCompact,
  businessDayUtcBounds,
  diffBusinessDateDays,
  resolveReportBusinessDateRange,
} from '../../src/shared/domain/business-date.ts';
import { computeDutchClockPrice } from '../../src/shared/domain/dutch-clock.ts';

test('Phase 3 Domain — Harbour Business Day (IST vs UTC) & Dutch Clock Price Engine', async (t) => {
  await t.test('businessDate resolves 00:15 IST, 04:59 IST, and 23:45 IST accurately vs UTC', () => {
    // 2026-06-15 00:15:00 IST == 2026-06-14 18:45:00 UTC (UTC is previous day!)
    const ist0015 = '2026-06-14T18:45:00.000Z';
    assert.equal(ist0015.slice(0, 10), '2026-06-14');
    assert.equal(businessDate(ist0015, 'Asia/Kolkata'), '2026-06-15');
    assert.equal(businessDateCompact(ist0015, 'Asia/Kolkata'), '20260615');

    // 2026-06-15 04:59:00 IST == 2026-06-14 23:29:00 UTC (classic 5 AM Kerala harbour auction!)
    const ist0459 = '2026-06-14T23:29:00.000Z';
    assert.equal(ist0459.slice(0, 10), '2026-06-14');
    assert.equal(businessDate(ist0459, 'Asia/Kolkata'), '2026-06-15');

    // 2026-06-15 23:45:00 IST == 2026-06-15 18:15:00 UTC (still 2026-06-15 IST)
    const ist2345 = '2026-06-15T18:15:00.000Z';
    assert.equal(businessDate(ist2345, 'Asia/Kolkata'), '2026-06-15');

    // UTC bounds for 2026-06-15 in Asia/Kolkata: 2026-06-14T18:30:00.000Z .. 2026-06-15T18:29:59.999Z
    const bounds = businessDayUtcBounds('2026-06-15', 'Asia/Kolkata');
    assert.equal(bounds.startIso, '2026-06-14T18:30:00.000Z');
    assert.equal(bounds.endIso, '2026-06-15T18:29:59.999Z');

    assert.equal(addBusinessDateDays('2026-06-15', 1), '2026-06-16');
    assert.equal(diffBusinessDateDays('2026-06-01', '2026-06-15'), 14);
  });

  await t.test('resolveReportBusinessDateRange enforces max 92-day span and valid ordering', () => {
    const valid = resolveReportBusinessDateRange({
      from: '2026-04-01',
      to: '2026-07-01', // 92 inclusive days (Apr 30 + May 31 + Jun 30 + Jul 1 = 92)
      tenantTz: 'Asia/Kolkata',
    });
    assert.equal(valid.ok, true);
    if (valid.ok) {
      assert.equal(valid.range.spanDays, 92);
      assert.equal(valid.range.fromIso, '2026-03-31T18:30:00.000Z');
      assert.equal(valid.range.toIso, '2026-07-01T18:29:59.999Z');
    }

    const tooWide = resolveReportBusinessDateRange({
      from: '2026-04-01',
      to: '2026-07-02', // 93 inclusive days -> must fail
      tenantTz: 'Asia/Kolkata',
    });
    assert.equal(tooWide.ok, false);

    const inverted = resolveReportBusinessDateRange({
      from: '2026-06-20',
      to: '2026-06-10',
      tenantTz: 'Asia/Kolkata',
    });
    assert.equal(inverted.ok, false);
  });

  await t.test('computeDutchClockPrice descends deterministically and clamps at s.19 floor under BLOCK', () => {
    const startedAtIso = '2026-06-15T00:00:00.000Z';
    const t0 = Date.parse(startedAtIso);

    // At t0 + 0ms -> start price
    const tick0 = computeDutchClockPrice({
      startPricePaise: 50000n,
      stepPaise: 2000n,
      intervalSec: 3,
      startedAtIso,
      nowMs: t0,
      speciesFloorPricePaise: 42000n,
      floorEnforcement: 'BLOCK',
    });
    assert.equal(tick0.currentPricePaise, 50000n);
    assert.equal(tick0.elapsedTicks, 0);
    assert.equal(tick0.reachedFloor, false);

    // At t0 + 6.5s -> 2 ticks elapsed -> 50000 - 4000 = 46000
    const tick2 = computeDutchClockPrice({
      startPricePaise: 50000n,
      stepPaise: 2000n,
      intervalSec: 3,
      startedAtIso,
      nowMs: t0 + 6500,
      speciesFloorPricePaise: 42000n,
      floorEnforcement: 'BLOCK',
    });
    assert.equal(tick2.currentPricePaise, 46000n);
    assert.equal(tick2.elapsedTicks, 2);
    assert.equal(tick2.reachedFloor, false);

    // At t0 + 30s -> 10 ticks elapsed (raw 30000), BLOCK clamps at species floor 42000
    const clamped = computeDutchClockPrice({
      startPricePaise: 50000n,
      stepPaise: 2000n,
      intervalSec: 3,
      startedAtIso,
      nowMs: t0 + 30_000,
      speciesFloorPricePaise: 42000n,
      floorEnforcement: 'BLOCK',
    });
    assert.equal(clamped.currentPricePaise, 42000n);
    assert.equal(clamped.effectiveFloorPaise, 42000n);
    assert.equal(clamped.reachedFloor, true);
    assert.equal(clamped.nextTickInMs, 0);

    // Under WARN enforcement without explicit Dutch floor, price may descend past species floor
    const warnMode = computeDutchClockPrice({
      startPricePaise: 50000n,
      stepPaise: 2000n,
      intervalSec: 3,
      startedAtIso,
      nowMs: t0 + 18_000, // 6 ticks -> 38000
      speciesFloorPricePaise: 42000n,
      floorEnforcement: 'WARN',
    });
    assert.equal(warnMode.currentPricePaise, 38000n);
    assert.equal(warnMode.reachedFloor, false);
  });
});
