import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeShipCameraFraming,
  resolvePortalLayoutMode,
} from '../../src/web/app/components/ship3d/shipFraming.ts';

test('resolvePortalLayoutMode classifies phones, portrait tablets, and split landscape screens cleanly', () => {
  assert.equal(resolvePortalLayoutMode(390, 844), 'phone');
  assert.equal(resolvePortalLayoutMode(639, 900), 'phone');

  assert.equal(resolvePortalLayoutMode(640, 960), 'tablet-stacked');
  assert.equal(resolvePortalLayoutMode(768, 1024), 'tablet-stacked');
  assert.equal(resolvePortalLayoutMode(820, 1180), 'tablet-stacked');
  assert.equal(resolvePortalLayoutMode(840, 900), 'tablet-stacked');
  assert.equal(resolvePortalLayoutMode(1024, 1366), 'tablet-stacked');

  assert.equal(resolvePortalLayoutMode(1024, 768), 'split');
  assert.equal(resolvePortalLayoutMode(1280, 720), 'split');
  assert.equal(resolvePortalLayoutMode(1440, 900), 'split');
  assert.equal(resolvePortalLayoutMode(900, 600), 'split');
});

test('computeShipCameraFraming keeps vessel horizontally centered and within viewport bounds on all tablets', () => {
  for (const [w, h] of [
    [640, 960],
    [768, 1024],
    [820, 1180],
    [840, 900],
    [1024, 1366],
  ] as const) {
    const f = computeShipCameraFraming(w, h);
    assert.equal(f.mode, 'tablet-stacked');
    assert.equal(f.shiftX, 0, `${w}x${h} tablet vessel is centered horizontally`);

    const aspect = w / h;
    const halfH = f.dist * Math.tan(((f.fovDeg * 0.5) * Math.PI) / 180);
    const halfW = halfH * aspect;
    const lookAtNdcY = -f.shiftY;
    const mastTopPx = ((1 - (lookAtNdcY + (5.8 - 1.05) / halfH)) * h) / 2;
    const keelBottomPx = ((1 - (lookAtNdcY + (-0.85 - 1.05) / halfH)) * h) / 2;
    const bottomCardTop = h - (h >= 1100 ? 276 : 256);

    assert.ok(mastTopPx >= 115, `${w}x${h} mast top (${mastTopPx.toFixed(0)}px) clears top tagline`);
    assert.ok(
      keelBottomPx <= bottomCardTop + 8,
      `${w}x${h} hull bottom (${keelBottomPx.toFixed(0)}px) clears bottom card (${bottomCardTop}px)`
    );
    assert.ok(halfW >= 5.0, `${w}x${h} horizontal frustum (${halfW.toFixed(2)}m) keeps bow & stern unclipped`);
  }
});

test('computeShipCameraFraming preserves left-stage optical shift on landscape tablets and desktop', () => {
  const ipadLand = computeShipCameraFraming(1024, 768);
  assert.equal(ipadLand.mode, 'split');
  assert.ok(ipadLand.shiftX > 0.3 && ipadLand.dist >= 20);

  const pc = computeShipCameraFraming(1280, 720);
  assert.equal(pc.mode, 'split');
  assert.equal(pc.fovDeg, 34);
  assert.equal(pc.dist, 19.2);
  assert.equal(pc.shiftX, 0.36);
  assert.equal(pc.shiftY, 0.34);
});
