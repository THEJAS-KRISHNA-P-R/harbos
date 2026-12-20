export type PortalLayoutMode = 'phone' | 'tablet-stacked' | 'split';

export interface ShipCameraFraming {
  mode: PortalLayoutMode;
  fovDeg: number;
  dist: number;
  shiftX: number;
  shiftY: number;
  minDist: number;
  maxDist: number;
}

/**
 * Resolves the responsive portal layout mode for a viewport size:
 * - `phone`: < 640px wide (3D ship hidden, flat borderless form)
 * - `split`: wide landscape viewports (>= 1024px landscape, or >= 768px with aspect >= 1.2)
 * - `tablet-stacked`: >= 640px portrait/tall tablets (tagline top, centered 3D ship middle, card bottom)
 */
export function resolvePortalLayoutMode(width: number, height: number): PortalLayoutMode {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  if (w < 640) return 'phone';
  const aspect = w / h;
  if ((w >= 1024 && aspect >= 1.0) || (w >= 768 && aspect >= 1.2)) {
    return 'split';
  }
  return 'tablet-stacked';
}

/**
 * Computes camera FOV, initial orbit distance, optical lens shift, and zoom limits
 * so the 3D fishing vessel fits completely unclipped inside its dedicated hero zone
 * on every tablet and desktop screen size without colliding with text or cards.
 */
export function computeShipCameraFraming(width: number, height: number): ShipCameraFraming {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const aspect = w / h;
  const mode = resolvePortalLayoutMode(w, h);

  if (mode === 'split') {
    const wide = aspect >= 1.45;
    const fovDeg = wide ? 34 : 36;
    const tanHalf = Math.tan(((fovDeg * 0.5) * Math.PI) / 180);
    // Guarantee comfortable left-stage horizontal room on tighter landscape tablets like 1024x768
    const dist = Math.max(19.2, 9.0 / (tanHalf * aspect));
    const shiftX = wide ? 0.36 : 0.39;
    const shiftY = wide ? 0.34 : 0.28;
    return {
      mode,
      fovDeg,
      dist,
      shiftX,
      shiftY,
      minDist: 5.2,
      maxDist: Math.max(26.0, dist + 6.0),
    };
  }

  // Stacked tablet mode (640..1023 portrait or 1024x1366 iPad Pro portrait):
  // Ship centered horizontally (shiftX = 0) in open vertical showcase above compact wide bottom card.
  const fovDeg = 38;
  const tanHalf = Math.tan(((fovDeg * 0.5) * Math.PI) / 180);
  const topClear = 128;
  const bottomCard = h >= 1100 ? 276 : 256;
  const openH = Math.max(260, h - topClear - bottomCard);

  // Horizontal constraint: fit ~8.3m angled ship length + comfortable side margins
  const distHoriz = 5.10 / (tanHalf * aspect);
  // Vertical constraint: fit 6.66m vessel height cleanly inside 82% of the open showcase band
  const distVert = (6.66 * h) / (2 * tanHalf * openH * 0.82);
  const dist = Math.min(27.0, Math.max(19.8, distHoriz, distVert));

  const halfHWorld = dist * tanHalf;
  const openMidY = topClear + openH * 0.5;
  const targetMidNdcY = 1 - (2 * openMidY) / h;
  const lookAtNdcY = targetMidNdcY - 0.82 / halfHWorld;
  const shiftY = Math.max(-0.34, Math.min(0.18, -lookAtNdcY));

  return {
    mode: mode === 'phone' ? 'tablet-stacked' : mode,
    fovDeg,
    dist,
    shiftX: 0,
    shiftY,
    minDist: 6.0,
    maxDist: Math.max(30.0, dist + 6.0),
  };
}
