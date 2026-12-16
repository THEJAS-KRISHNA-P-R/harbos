import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeVirtualWindow } from '../../src/web/lib/table-window.ts';

describe('computeVirtualWindow', () => {
  it('disables virtualization cleanly when totalRows is at or below threshold', () => {
    const res = computeVirtualWindow({
      totalRows: 60,
      scrollTop: 0,
      viewportHeight: 560,
      rowHeight: 48,
      threshold: 60,
    });
    assert.equal(res.virtualized, false);
    assert.equal(res.startIndex, 0);
    assert.equal(res.endIndex, 60);
    assert.equal(res.topSpacerPx, 0);
    assert.equal(res.bottomSpacerPx, 0);
  });

  it('windows large datasets accurately and preserves total scroll height invariant', () => {
    const totalRows = 1000;
    const rowHeight = 48;
    const res = computeVirtualWindow({
      totalRows,
      scrollTop: 2400, // row 50
      viewportHeight: 480, // 10 visible rows
      rowHeight,
      overscan: 6,
      threshold: 60,
    });
    assert.equal(res.virtualized, true);
    assert.equal(res.startIndex, 44);
    assert.equal(res.endIndex, 66);
    const renderedPx = (res.endIndex - res.startIndex) * rowHeight;
    assert.equal(res.topSpacerPx + renderedPx + res.bottomSpacerPx, totalRows * rowHeight);
  });

  it('clamps scroll offsets beyond bottom or below zero safely', () => {
    const bottom = computeVirtualWindow({
      totalRows: 500,
      scrollTop: 999_999,
      viewportHeight: 500,
      rowHeight: 50,
      overscan: 4,
      threshold: 60,
    });
    assert.equal(bottom.endIndex, 500);
    assert.equal(bottom.bottomSpacerPx, 0);

    const top = computeVirtualWindow({
      totalRows: 500,
      scrollTop: -200,
      viewportHeight: 500,
      rowHeight: 50,
      overscan: 4,
      threshold: 60,
    });
    assert.equal(top.startIndex, 0);
    assert.equal(top.topSpacerPx, 0);
  });
});
