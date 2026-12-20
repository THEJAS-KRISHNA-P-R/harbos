export type Rgb = readonly [number, number, number];

export interface ShipSubMesh {
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  matProps: Float32Array; // [roughness, metalness, emissive]
  indices: Uint32Array;
  pivot: readonly [number, number, number];
}

export interface ShipAssembly {
  hull: ShipSubMesh;
  radar: ShipSubMesh;
  propeller: ShipSubMesh;
  crane: ShipSubMesh;
  netDrum: ShipSubMesh;
  flag: ShipSubMesh;
  glass: ShipSubMesh;
  stats: {
    partCount: number;
    vertexCount: number;
    triangleCount: number;
  };
}

// 0 hullNavy, 1 hullDark, 2 oxide, 3 oxideDeep, 4 bootWhite, 5 deckGrey, 6 deckWood,
// 7 cabinWhite, 8 cabinShade, 9 steel, 10 steelChrome, 11 steelDark, 12 rubber, 13 rope,
// 14 glass, 15 cobalt, 16 cobaltDeep, 17 skyAccent, 18 amber, 19 crimson, 20 bronze,
// 21 silverFish, 22 warmGlow, 23 trawlNet
const PAL: readonly (readonly [number, number, number, number, number])[] = [
  [0.09, 0.19, 0.37, 0.35, 0.20], [0.05, 0.11, 0.22, 0.55, 0.20], [0.56, 0.19, 0.15, 0.56, 0.10], [0.40, 0.12, 0.10, 0.62, 0.14],
  [0.94, 0.96, 0.98, 0.28, 0.08], [0.27, 0.34, 0.44, 0.78, 0.04], [0.48, 0.37, 0.26, 0.76, 0.04], [0.95, 0.97, 0.99, 0.31, 0.10],
  [0.80, 0.84, 0.90, 0.38, 0.20], [0.58, 0.64, 0.72, 0.30, 0.82], [0.80, 0.85, 0.91, 0.22, 0.88], [0.19, 0.24, 0.32, 0.44, 0.76],
  [0.09, 0.11, 0.15, 0.82, 0.06], [0.73, 0.65, 0.49, 0.86, 0.02], [0.10, 0.26, 0.45, 0.06, 0.60], [0.11, 0.40, 0.66, 0.38, 0.24],
  [0.07, 0.25, 0.46, 0.56, 0.16], [0.26, 0.70, 0.95, 0.24, 0.16], [0.89, 0.45, 0.12, 0.38, 0.38], [0.78, 0.16, 0.14, 0.38, 0.15],
  [0.72, 0.53, 0.22, 0.22, 0.90], [0.75, 0.81, 0.89, 0.26, 0.45], [1.00, 0.92, 0.72, 0.18, 0.10], [0.14, 0.34, 0.54, 0.88, 0.04],
];

const c = (idx: number): Rgb => { const e = PAL[idx]!; return [e[0], e[1], e[2]]; };
const rm = (idx: number): readonly [number, number] => { const e = PAL[idx]!; return [e[3], e[4]]; };
type Pt = readonly [number, number, number];
interface MeshAcc {
  pos: Float32Array;
  norm: Float32Array;
  col: Float32Array;
  mat: Float32Array;
  idx: Uint32Array;
  vLen: number;
  iLen: number;
  parts: number;
}

const makeAcc = (initVerts = 256, initIdx = 768): MeshAcc => ({
  pos: new Float32Array(initVerts * 3),
  norm: new Float32Array(initVerts * 3),
  col: new Float32Array(initVerts * 3),
  mat: new Float32Array(initVerts * 3),
  idx: new Uint32Array(initIdx),
  vLen: 0,
  iLen: 0,
  parts: 0,
});

function growF32(src: Float32Array, needed: number): Float32Array {
  let cap = src.length || 768;
  while (cap < needed) cap *= 2;
  const dst = new Float32Array(cap);
  dst.set(src);
  return dst;
}

function reserveVerts(acc: MeshAcc, addCount: number): void {
  const needed = (acc.vLen + addCount) * 3;
  if (needed > acc.pos.length) {
    acc.pos = growF32(acc.pos, needed);
    acc.norm = growF32(acc.norm, needed);
    acc.col = growF32(acc.col, needed);
    acc.mat = growF32(acc.mat, needed);
  }
}

function reserveIndices(acc: MeshAcc, addCount: number): void {
  const needed = acc.iLen + addCount;
  if (needed > acc.idx.length) {
    let cap = acc.idx.length || 768;
    while (cap < needed) cap *= 2;
    const dst = new Uint32Array(cap);
    dst.set(acc.idx);
    acc.idx = dst;
  }
}

function toSubMesh(acc: MeshAcc, pivot: Pt): ShipSubMesh {
  const vEnd = acc.vLen * 3;
  return {
    positions: acc.pos.subarray(0, vEnd),
    normals: acc.norm.subarray(0, vEnd),
    colors: acc.col.subarray(0, vEnd),
    matProps: acc.mat.subarray(0, vEnd),
    indices: acc.idx.subarray(0, acc.iLen),
    pivot,
  };
}

let scratchNorm = new Float32Array(2048 * 3);

function pushVert(
  acc: MeshAcc,
  x: number, y: number, z: number,
  nx: number, ny: number, nz: number,
  cr: number, cg: number, cb: number,
  rough: number, metal: number, emis: number
): void {
  const o = acc.vLen * 3;
  acc.pos[o] = x; acc.pos[o + 1] = y; acc.pos[o + 2] = z;
  acc.norm[o] = nx; acc.norm[o + 1] = ny; acc.norm[o + 2] = nz;
  acc.col[o] = cr; acc.col[o + 1] = cg; acc.col[o + 2] = cb;
  acc.mat[o] = rough; acc.mat[o + 1] = metal; acc.mat[o + 2] = emis;
  acc.vLen++;
}

function pushTri(acc: MeshAcc, a: Pt, b: Pt, d: Pt, col: Rgb, rough: number, metal: number, emis = 0): void {
  const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
  const vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const inv = 1 / (Math.hypot(nx, ny, nz) || 1);
  nx *= inv; ny *= inv; nz *= inv;
  reserveVerts(acc, 3);
  reserveIndices(acc, 3);
  const base = acc.vLen;
  const cr = col[0], cg = col[1], cb = col[2];
  pushVert(acc, a[0], a[1], a[2], nx, ny, nz, cr, cg, cb, rough, metal, emis);
  pushVert(acc, b[0], b[1], b[2], nx, ny, nz, cr, cg, cb, rough, metal, emis);
  pushVert(acc, d[0], d[1], d[2], nx, ny, nz, cr, cg, cb, rough, metal, emis);
  const ii = acc.iLen;
  acc.idx[ii] = base; acc.idx[ii + 1] = base + 1; acc.idx[ii + 2] = base + 2;
  acc.iLen = ii + 3;
}

function pushQuad(acc: MeshAcc, a: Pt, b: Pt, d: Pt, e: Pt, col: Rgb, r: number, m: number, em = 0): void {
  pushTri(acc, a, b, d, col, r, m, em);
  pushTri(acc, a, d, e, col, r, m, em);
}

/**
 * Emits a smooth indexed surface from a 2D vertex grid [rows][cols].
 * Quads follow (r,c)->(nr,c)->(nr,nc)->(r,nc) with accumulated smooth unit normals.
 */
function pushSmoothGrid(
  acc: MeshAcc,
  grid: readonly (readonly Pt[])[],
  wrapRows: boolean,
  wrapCols: boolean,
  col: Rgb,
  rough: number,
  metal: number,
  emis = 0,
  colFn?: (r: number, c: number) => Rgb
): void {
  const rows = grid.length;
  const cols = grid[0]?.length ?? 0;
  if (rows < 2 || cols < 2) return;

  const total = rows * cols;
  const nLen3 = total * 3;
  if (scratchNorm.length < nLen3) {
    scratchNorm = new Float32Array(nLen3 * 2);
  }
  scratchNorm.fill(0, 0, nLen3);

  const rLimit = wrapRows ? rows : rows - 1;
  const cLimit = wrapCols ? cols : cols - 1;
  const base = acc.vLen;

  reserveVerts(acc, total);
  reserveIndices(acc, rLimit * cLimit * 6);

  const idx = acc.idx;
  let iLen = acc.iLen;

  const addFace = (ia: number, ib: number, ic: number, pa: Pt, pb: Pt, pc: Pt) => {
    const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2];
    const vx = pc[0] - pa[0], vy = pc[1] - pa[1], vz = pc[2] - pa[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-8) return;
    const inv = 1 / len;
    const fnx = nx * inv, fny = ny * inv, fnz = nz * inv;
    const oa = ia * 3, ob = ib * 3, oc = ic * 3;
    scratchNorm[oa]! += fnx; scratchNorm[oa + 1]! += fny; scratchNorm[oa + 2]! += fnz;
    scratchNorm[ob]! += fnx; scratchNorm[ob + 1]! += fny; scratchNorm[ob + 2]! += fnz;
    scratchNorm[oc]! += fnx; scratchNorm[oc + 1]! += fny; scratchNorm[oc + 2]! += fnz;
    idx[iLen++] = base + ia;
    idx[iLen++] = base + ib;
    idx[iLen++] = base + ic;
  };

  for (let r = 0; r < rLimit; r++) {
    const nr = (r + 1) % rows;
    const rowR = grid[r]!;
    const rowNR = grid[nr]!;
    const rOff = r * cols;
    const nrOff = nr * cols;
    for (let k = 0; k < cLimit; k++) {
      const nc = (k + 1) % cols;
      const i00 = rOff + k;
      const i10 = nrOff + k;
      const i11 = nrOff + nc;
      const i01 = rOff + nc;
      const p00 = rowR[k]!;
      const p10 = rowNR[k]!;
      const p11 = rowNR[nc]!;
      const p01 = rowR[nc]!;
      addFace(i00, i10, i11, p00, p10, p11);
      addFace(i00, i11, i01, p00, p11, p01);
    }
  }
  acc.iLen = iLen;

  const baseCr = col[0], baseCg = col[1], baseCb = col[2];
  for (let r = 0; r < rows; r++) {
    const rowR = grid[r]!;
    const rOff = r * cols;
    for (let k = 0; k < cols; k++) {
      const p = rowR[k]!;
      const vo = (rOff + k) * 3;
      let nx = scratchNorm[vo]!, ny = scratchNorm[vo + 1]!, nz = scratchNorm[vo + 2]!;
      let nLen = Math.hypot(nx, ny, nz);
      if (nLen < 1e-6) {
        nx = 0; ny = 1; nz = 0; nLen = 1;
      }
      const inv = 1 / nLen;
      if (colFn) {
        const vc = colFn(r, k);
        pushVert(acc, p[0], p[1], p[2], nx * inv, ny * inv, nz * inv, vc[0], vc[1], vc[2], rough, metal, emis);
      } else {
        pushVert(acc, p[0], p[1], p[2], nx * inv, ny * inv, nz * inv, baseCr, baseCg, baseCb, rough, metal, emis);
      }
    }
  }
}

const BOX_FACES: readonly (readonly [number, number, number, number])[] = [
  [0, 1, 2, 3], [4, 5, 6, 7], [3, 2, 6, 5], [4, 7, 1, 0], [1, 7, 6, 2], [4, 0, 3, 5],
];

function addBox(
  acc: MeshAcc, cx: number, cy: number, cz: number, sx: number, sy: number, sz: number,
  col: Rgb, rough: number, metal: number, rx = 0, ry = 0, rz = 0, emis = 0
): void {
  acc.parts++;
  const hx = sx * 0.5, hy = sy * 0.5, hz = sz * 0.5;
  const cxR = Math.cos(rx), sxR = Math.sin(rx), cyR = Math.cos(ry), syR = Math.sin(ry), czR = Math.cos(rz), szR = Math.sin(rz);
  const xf = (x: number, y: number, z: number): Pt => {
    const x1 = x * czR - y * szR, y1 = x * szR + y * czR;
    const y2 = y1 * cxR - z * sxR, z2 = y1 * sxR + z * cxR;
    return [x1 * cyR + z2 * syR + cx, y2 + cy, -x1 * syR + z2 * cyR + cz];
  };
  const v: [Pt, Pt, Pt, Pt, Pt, Pt, Pt, Pt] = [
    xf(-hx, -hy, hz), xf(hx, -hy, hz), xf(hx, hy, hz), xf(-hx, hy, hz),
    xf(-hx, -hy, -hz), xf(-hx, hy, -hz), xf(hx, hy, -hz), xf(hx, -hy, -hz),
  ];
  for (let i = 0; i < 6; i++) {
    const f = BOX_FACES[i]!;
    pushQuad(acc, v[f[0]]!, v[f[1]]!, v[f[2]]!, v[f[3]]!, col, rough, metal, emis);
  }
}

// [cx, cy, cz, sx, sy, sz, ci, rx?, ry?, rz?, emis?]
type BoxT = readonly [number, number, number, number, number, number, number, number?, number?, number?, number?];
const addBoxes = (acc: MeshAcc, list: readonly BoxT[]) => {
  for (const b of list) {
    const [r, m] = rm(b[6]);
    addBox(acc, b[0], b[1], b[2], b[3], b[4], b[5], c(b[6]), r, m, b[7] ?? 0, b[8] ?? 0, b[9] ?? 0, b[10] ?? 0);
  }
};

function addCyl(
  acc: MeshAcc, p0: Pt, p1: Pt, r0: number, r1: number, segs: number,
  col: Rgb, rough: number, metal: number, cap0 = true, cap1 = true
): void {
  acc.parts++;
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  const len = Math.hypot(dx, dy, dz) || 1, tx = dx / len, ty = dy / len, tz = dz / len;
  let ux = Math.abs(ty) < 0.9 ? 0 : 1, uy = Math.abs(ty) < 0.9 ? 1 : 0, uz = 0;
  let bx = ty * uz - tz * uy, by = tz * ux - tx * uz, bz = tx * uy - ty * ux;
  const bLen = Math.hypot(bx, by, bz) || 1;
  bx /= bLen; by /= bLen; bz /= bLen;
  ux = ty * bz - tz * by; uy = tz * bx - tx * bz; uz = tx * by - ty * bx;
  const grid: Pt[][] = [];
  const rA: Pt[] = [], rB: Pt[] = [];
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
    const ox = bx * ca + ux * sa, oy = by * ca + uy * sa, oz = bz * ca + uz * sa;
    const pa: Pt = [p0[0] + ox * r0, p0[1] + oy * r0, p0[2] + oz * r0];
    const pb: Pt = [p1[0] + ox * r1, p1[1] + oy * r1, p1[2] + oz * r1];
    rA.push(pa);
    rB.push(pb);
    grid.push([pa, pb]);
  }
  pushSmoothGrid(acc, grid, true, false, col, rough, metal);
  for (let i = 1; i < segs - 1; i++) {
    if (cap0 && r0 > 0.001) pushTri(acc, rA[0]!, rA[i + 1]!, rA[i]!, col, rough, metal);
    if (cap1 && r1 > 0.001) pushTri(acc, rB[0]!, rB[i]!, rB[i + 1]!, col, rough, metal);
  }
}

// [x0, y0, z0, x1, y1, z1, r0, r1, segs, ci]
type CylT = readonly [number, number, number, number, number, number, number, number, number, number];
const addCyls = (acc: MeshAcc, list: readonly CylT[]) => {
  for (const s of list) {
    const [r, m] = rm(s[9]);
    addCyl(acc, [s[0], s[1], s[2]], [s[3], s[4], s[5]], s[6], s[7], s[8], c(s[9]), r, m);
  }
};

function addPipe(acc: MeshAcc, pts: readonly Pt[], r: number, segs: number, col: Rgb, rough: number, metal: number): void {
  for (let i = 0; i < pts.length - 1; i++) {
    addCyl(acc, pts[i]!, pts[i + 1]!, r, r, segs, col, rough, metal, i === 0, i === pts.length - 2);
  }
}

/** Smooth continuous tube swept along a 3D polyline using parallel-transport frames. */
function addTubePath(
  acc: MeshAcc,
  pts: readonly Pt[],
  rad: number,
  segs: number,
  col: Rgb,
  rough: number,
  metal: number,
  capEnds = true
): void {
  if (pts.length < 2) return;
  acc.parts++;
  const n = pts.length;
  const tangents: Pt[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)]!;
    const b = pts[Math.min(n - 1, i + 1)]!;
    const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2];
    const l = Math.hypot(dx, dy, dz) || 1;
    tangents.push([dx / l, dy / l, dz / l]);
  }
  const t0 = tangents[0]!;
  let nx = Math.abs(t0[1]) < 0.9 ? 0 : 1, ny = Math.abs(t0[1]) < 0.9 ? 1 : 0, nz = 0;
  let bx = t0[1] * nz - t0[2] * ny, by = t0[2] * nx - t0[0] * nz, bz = t0[0] * ny - t0[1] * nx;
  const bl = Math.hypot(bx, by, bz) || 1;
  bx /= bl; by /= bl; bz /= bl;
  let ux = t0[1] * bz - t0[2] * by, uy = t0[2] * bx - t0[0] * bz, uz = t0[0] * by - t0[1] * bx;

  const grid: Pt[][] = Array.from({ length: segs }, () => []);
  for (let k = 0; k < n; k++) {
    const tk = tangents[k]!;
    if (k > 0) {
      // Re-orthogonalize parallel transport frame cleanly
      const dotB = bx * tk[0] + by * tk[1] + bz * tk[2];
      bx -= dotB * tk[0]; by -= dotB * tk[1]; bz -= dotB * tk[2];
      const bLen = Math.hypot(bx, by, bz) || 1;
      bx /= bLen; by /= bLen; bz /= bLen;
      ux = tk[1] * bz - tk[2] * by;
      uy = tk[2] * bx - tk[0] * bz;
      uz = tk[0] * by - tk[1] * bx;
    }
    const pk = pts[k]!;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
      const ox = bx * ca + ux * sa, oy = by * ca + uy * sa, oz = bz * ca + uz * sa;
      grid[i]!.push([pk[0] + ox * rad, pk[1] + oy * rad, pk[2] + oz * rad]);
    }
  }
  pushSmoothGrid(acc, grid, true, false, col, rough, metal);
  if (capEnds) {
    for (let i = 1; i < segs - 1; i++) {
      pushTri(acc, grid[0]![0]!, grid[i + 1]![0]!, grid[i]![0]!, col, rough, metal);
      pushTri(acc, grid[0]![n - 1]!, grid[i]![n - 1]!, grid[i + 1]![n - 1]!, col, rough, metal);
    }
  }
}

function addHelixCoil(
  acc: MeshAcc,
  center: Pt,
  axis: 'x' | 'y' | 'z',
  coilRadius: number,
  wireRadius: number,
  length: number,
  turns: number,
  stepsPerTurn: number,
  tubeSegs: number,
  col: Rgb,
  rough: number,
  metal: number,
  radialTaper = 0
): void {
  const totalSteps = Math.max(8, Math.round(turns * stepsPerTurn));
  const pts: Pt[] = [];
  const halfLen = length * 0.5;
  for (let i = 0; i <= totalSteps; i++) {
    const t = i / totalSteps;
    const ang = t * turns * Math.PI * 2;
    const r = coilRadius + radialTaper * t;
    const ax = -halfLen + t * length;
    const p1 = Math.cos(ang) * r, p2 = Math.sin(ang) * r;
    if (axis === 'x') pts.push([center[0] + ax, center[1] + p1, center[2] + p2]);
    else if (axis === 'y') pts.push([center[0] + p1, center[1] + ax, center[2] - p2]);
    else pts.push([center[0] + p1, center[1] + p2, center[2] + ax]);
  }
  addTubePath(acc, pts, wireRadius, tubeSegs, col, rough, metal, true);
}

function addTorus(
  acc: MeshAcc, center: Pt, axis: 'x' | 'y' | 'z',
  majR: number, minR: number, uSegs: number, vSegs: number,
  col: Rgb, rough: number, metal: number, altCol?: Rgb
): void {
  acc.parts++;
  const rings: Pt[][] = [];
  for (let i = 0; i < uSegs; i++) {
    const u = (i / uSegs) * Math.PI * 2, cu = Math.cos(u), su = Math.sin(u);
    const ring: Pt[] = [];
    for (let j = 0; j < vSegs; j++) {
      const v = (j / vSegs) * Math.PI * 2, r = majR + minR * Math.cos(v);
      const p1 = r * cu, p2 = r * su, p3 = minR * Math.sin(v);
      ring.push(axis === 'y' ? [center[0] + p1, center[1] + p3, center[2] - p2]
        : axis === 'x' ? [center[0] + p3, center[1] + p1, center[2] + p2]
        : [center[0] + p1, center[1] + p2, center[2] + p3]);
    }
    rings.push(ring);
  }
  pushSmoothGrid(
    acc,
    rings,
    true,
    true,
    col,
    rough,
    metal,
    0,
    altCol ? (i) => (Math.floor((i / uSegs) * 4) % 2 === 1 ? altCol : col) : undefined
  );
}

function addLathe(
  acc: MeshAcc, center: Pt, axis: 'x' | 'y' | 'z', profile: readonly (readonly [number, number])[],
  segs: number, col: Rgb, rough: number, metal: number
): void {
  acc.parts++;
  const grid: Pt[][] = Array.from({ length: segs }, () => []);
  for (let p = 0; p < profile.length; p++) {
    const [ax, rad] = profile[p]!;
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
      grid[i]!.push(
        axis === 'y'
          ? [center[0] + ca * rad, center[1] + ax, center[2] - sa * rad]
          : axis === 'x'
          ? [center[0] + ax, center[1] + ca * rad, center[2] + sa * rad]
          : [center[0] + ca * rad, center[1] + sa * rad, center[2] + ax]
      );
    }
  }
  pushSmoothGrid(acc, grid, true, false, col, rough, metal);
}

function addSphere(acc: MeshAcc, center: Pt, r: number, segsU: number, segsV: number, col: Rgb, rough: number, metal: number, emis = 0): void {
  acc.parts++;
  const grid: Pt[][] = Array.from({ length: segsU }, () => []);
  for (let v = 0; v <= segsV; v++) {
    const phi = (v / segsV) * Math.PI;
    const ax = Math.cos(phi) * r;
    const rad = Math.max(1e-4, Math.sin(phi) * r);
    for (let u = 0; u < segsU; u++) {
      const a = (u / segsU) * Math.PI * 2;
      grid[u]!.push([center[0] + Math.cos(a) * rad, center[1] + ax, center[2] - Math.sin(a) * rad]);
    }
  }
  pushSmoothGrid(acc, grid, true, false, col, rough, metal, emis);
}

function addChain(acc: MeshAcc, p0: Pt, p1: Pt, links: number, linkR: number, wireR: number, col: Rgb): void {
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
  for (let i = 0; i < links; i++) {
    const t = (i + 0.5) / links;
    addTorus(acc, [p0[0] + dx * t, p0[1] + dy * t, p0[2] + dz * t], i % 2 === 0 ? 'x' : 'y', linkR, wireR, 14, 7, col, 0.36, 0.85);
  }
}

function addHandwheel(acc: MeshAcc, center: Pt, axis: 'x' | 'y' | 'z', radius: number, spokes: number, col: Rgb): void {
  addTorus(acc, center, axis, radius, radius * 0.14, 20, 8, col, 0.32, 0.82);
  for (let i = 0; i < spokes; i++) {
    const a = (i / spokes) * Math.PI * 2, ca = Math.cos(a) * radius, sa = Math.sin(a) * radius;
    const end: Pt = axis === 'x'
      ? [center[0], center[1] + ca, center[2] + sa]
      : axis === 'y'
      ? [center[0] + ca, center[1], center[2] + sa]
      : [center[0] + ca, center[1] + sa, center[2]];
    addCyl(acc, center, end, radius * 0.08, radius * 0.08, 6, col, 0.34, 0.82);
  }
}

function addRailing(acc: MeshAcc, pts: readonly Pt[], h: number, col: Rgb, r = 0.015, tiers = 2): void {
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    addCyl(acc, p, [p[0], p[1] + h, p[2]], r, r, 10, col, 0.28, 0.78);
    if (i < pts.length - 1) {
      const q = pts[i + 1]!;
      for (let t = 1; t <= tiers; t++) {
        const yF = h * (t / tiers);
        addCyl(acc, [p[0], p[1] + yF, p[2]], [q[0], q[1] + yF, q[2]], r * (t === tiers ? 1.15 : 0.82), r * (t === tiers ? 1.15 : 0.82), 10, col, 0.28, 0.78);
      }
    }
  }
}

function addStairs(acc: MeshAcc, bot: Pt, top: Pt, width: number, steps: number, col: Rgb, railCol: Rgb): void {
  const hw = width * 0.5, dx = top[0] - bot[0], dy = top[1] - bot[1], dz = top[2] - bot[2];
  const horiz = Math.hypot(dx, dz) || 1, rx = (-dz / horiz) * hw, rz = (dx / horiz) * hw;
  const p0L: Pt = [bot[0] - rx, bot[1], bot[2] - rz], p0R: Pt = [bot[0] + rx, bot[1], bot[2] + rz];
  const p1L: Pt = [top[0] - rx, top[1], top[2] - rz], p1R: Pt = [top[0] + rx, top[1], top[2] + rz];
  addCyl(acc, p0L, p1L, 0.025, 0.025, 10, col, 0.40, 0.72);
  addCyl(acc, p0R, p1R, 0.025, 0.025, 10, col, 0.40, 0.72);
  addRailing(acc, [p0L, p1L], 0.34, railCol, 0.013, 2);
  addRailing(acc, [p0R, p1R], 0.34, railCol, 0.013, 2);
  const yaw = Math.atan2(dx, dz);
  for (let i = 1; i <= steps; i++) {
    const t = i / (steps + 1);
    const sx = bot[0] + dx * t, sy = bot[1] + dy * t, sz = bot[2] + dz * t;
    addBox(acc, sx, sy, sz, width, 0.026, 0.14, c(11), 0.55, 0.70, 0, yaw, 0);
    addBox(acc, sx, sy + 0.015, sz, width * 0.9, 0.008, 0.02, c(18), 0.45, 0.25, 0, yaw, 0);
  }
}

function addLadder(acc: MeshAcc, bot: Pt, top: Pt, width: number, rungs: number, col: Rgb): void {
  const hw = width * 0.5, dx = top[0] - bot[0], dy = top[1] - bot[1], dz = top[2] - bot[2];
  const h = Math.hypot(dx, dz) || 1, rx = h > 0.05 ? (-dz / h) * hw : hw, rz = h > 0.05 ? (dx / h) * hw : 0;
  addCyl(acc, [bot[0] - rx, bot[1], bot[2] - rz], [top[0] - rx, top[1], top[2] - rz], 0.016, 0.016, 10, col, 0.35, 0.78);
  addCyl(acc, [bot[0] + rx, bot[1], bot[2] + rz], [top[0] + rx, top[1], top[2] + rz], 0.016, 0.016, 10, col, 0.35, 0.78);
  for (let i = 1; i <= rungs; i++) {
    const t = i / (rungs + 1), cx = bot[0] + dx * t, cy = bot[1] + dy * t, cz = bot[2] + dz * t;
    addCyl(acc, [cx - rx, cy, cz - rz], [cx + rx, cy, cz + rz], 0.012, 0.012, 8, col, 0.35, 0.78);
  }
}

// [z, keelY, chineX, chineY, waterX, waterY, sheerX, sheerY, deckY]
const HULL_RAW: readonly (readonly number[])[] = [
  [-4.72, -0.44, 1.06, -0.18, 1.26, 0.14, 1.38, 1.10, 0.88],
  [-4.05, -0.78, 1.24, -0.22, 1.44, 0.14, 1.54, 1.12, 0.88],
  [-2.90, -0.96, 1.39, -0.26, 1.56, 0.14, 1.65, 1.14, 0.88],
  [-1.40, -1.04, 1.45, -0.28, 1.61, 0.14, 1.69, 1.15, 0.88],
  [ 0.10, -1.05, 1.45, -0.28, 1.60, 0.14, 1.68, 1.18, 0.90],
  [ 1.25, -1.02, 1.35, -0.25, 1.52, 0.14, 1.62, 1.27, 1.14],
  [ 2.45, -0.94, 1.13, -0.18, 1.33, 0.15, 1.46, 1.39, 1.24],
  [ 3.50, -0.83, 0.80, -0.06, 1.02, 0.16, 1.21, 1.53, 1.34],
  [ 4.40, -0.66, 0.40,  0.04, 0.62, 0.18, 0.83, 1.67, 1.44],
  [ 5.02, -0.44, 0.12,  0.10, 0.24, 0.20, 0.36, 1.77, 1.52],
  [ 5.36, -0.10, 0.01,  0.14, 0.02, 0.24, 0.04, 1.85, 1.58],
];

function buildHull(acc: MeshAcc): void {
  acc.parts++;
  const subDiv = 8;
  const stns: number[][] = [];
  for (let i = 0; i < HULL_RAW.length - 1; i++) {
    const a = HULL_RAW[i]!, b = HULL_RAW[i + 1]!;
    for (let s = 0; s < subDiv; s++) {
      const t = s / subDiv;
      // Smooth Hermite interpolation along longitudinal station curve
      const ts = t * t * (3 - 2 * t);
      stns.push(
        a.map((v, k) =>
          k === 8 && Math.abs(b[k]! - v) > 0.18
            ? (t > 0.4 ? b[k]! : v)
            : k === 0
            ? v + (b[k]! - v) * t
            : v + (b[k]! - v) * (k === 6 || k === 4 || k === 2 ? ts : t)
        )
      );
    }
  }
  stns.push([...HULL_RAW[HULL_RAW.length - 1]!]);

  // Smooth lofted longitudinal grids per material band (keel, bilge, boot stripe, upper hull)
  const buildBandGrid = (sg: number, ringA: (s: number[]) => Pt[], pts: Pt[][]) => {
    for (let i = 0; i < stns.length; i++) {
      const s = stns[i]!;
      pts.push(ringA(s));
    }
    return sg > 0 ? [...pts].reverse() : pts;
  };

  const makeLoft = (
    sampleRing: (s: number[], sg: number) => Pt[],
    ci: number,
    r: number,
    m: number
  ) => {
    for (const sg of [-1, 1]) {
      const grid = buildBandGrid(sg, (s) => sampleRing(s, sg), []);
      pushSmoothGrid(acc, grid, false, false, c(ci), r, m);
    }
  };

  // Bottom oxide deep curved across 4 bilge sub-arcs
  makeLoft((s, sg) => {
    const out: Pt[] = [];
    for (let u = 0; u <= 4; u++) {
      const t = u / 4;
      const arch = Math.sin(t * Math.PI) * 0.04;
      out.push([sg * s[2]! * t, s[1]! + (s[3]! - s[1]!) * (t * t * 0.7 + t * 0.3) - arch, s[0]!]);
    }
    return out;
  }, 3, 0.66, 0.06);

  // Lower hull red oxide curved across 3 waterline flare sub-arcs
  makeLoft((s, sg) => {
    const out: Pt[] = [];
    for (let u = 0; u <= 3; u++) {
      const t = u / 3;
      const flare = Math.sin(t * Math.PI) * 0.035;
      out.push([sg * (s[2]! + (s[4]! - s[2]!) * t + flare), s[3]! + (s[5]! - s[3]!) * t, s[0]!]);
    }
    return out;
  }, 2, 0.54, 0.08);

  // Clean boot-topping white stripe
  makeLoft((s, sg) => [
    [sg * s[4]!, s[5]!, s[0]!],
    [sg * (s[4]! + 0.01), s[5]! + 0.055, s[0]!],
    [sg * (s[4]! + 0.02), s[5]! + 0.11, s[0]!],
  ], 4, 0.26, 0.05);

  // Upper flared navy topsides curved across 4 sub-arcs
  makeLoft((s, sg) => {
    const out: Pt[] = [];
    const x0 = s[4]! + 0.02, y0 = s[5]! + 0.11;
    for (let u = 0; u <= 4; u++) {
      const t = u / 4;
      const concave = Math.sin(t * Math.PI) * 0.03;
      out.push([sg * (x0 + (s[6]! - x0) * t + concave), y0 + (s[7]! - y0) * t, s[0]!]);
    }
    return out;
  }, 0, 0.34, 0.22);

  // Deck floor, inner bulwarks, rubbing strakes, sheer rails & stanchions
  for (let i = 0; i < stns.length - 1; i++) {
    const s0 = stns[i]!, s1 = stns[i + 1]!;
    const w0 = Math.max(0.02, s0[6]! - 0.08), w1 = Math.max(0.02, s1[6]! - 0.08);
    // Main deck floor (facing strictly +Y upward!)
    pushQuad(acc, [-w0, s0[8]!, s0[0]!], [-w1, s1[8]!, s1[0]!], [w1, s1[8]!, s1[0]!], [w0, s0[8]!, s0[0]!], c(s0[0]! < 1.15 ? 5 : 6), 0.78, 0.04);

    for (const sg of [-1, 1]) {
      const p0i: Pt = [sg * w0, s0[8]!, s0[0]!], p1i: Pt = [sg * w1, s1[8]!, s1[0]!];
      const p0t: Pt = [sg * (s0[6]! - 0.04), s0[7]!, s0[0]!], p1t: Pt = [sg * (s1[6]! - 0.04), s1[7]!, s1[0]!];
      if (sg > 0) pushQuad(acc, p0t, p0i, p1i, p1t, c(8), 0.48, 0.06);
      else pushQuad(acc, p0i, p0t, p1t, p1i, c(8), 0.48, 0.06);

      if (i % 3 === 1 && s0[0]! < 4.85) {
        addBox(acc, sg * (s0[6]! - 0.06), (s0[8]! + s0[7]!) * 0.5, s0[0]!, 0.045, s0[7]! - s0[8]!, 0.036, c(7), 0.42, 0.15);
      }
      if (i % 7 === 3 && s0[0]! > -4.35 && s0[0]! < 1.8) {
        // Freeing scupper port with bolted frame
        addBox(acc, sg * (s0[6]! - 0.02), s0[8]! + 0.07, s0[0]!, 0.045, 0.075, 0.28, c(1), 0.80, 0.05);
        addBox(acc, sg * (s0[6]! + 0.004), s0[8]! + 0.105, s0[0]!, 0.015, 0.018, 0.30, c(9), 0.36, 0.80);
      }
    }
  }

  // Smooth continuous D-rubber strake & capping rail along full hull length
  for (const sg of [-1, 1]) {
    addTubePath(acc, stns.map((s): Pt => [(s[6]! + s[4]!) * 0.52 * sg, s[7]! - 0.09, s[0]!]), 0.052, 12, c(12), 0.85, 0.05, true);
    addTubePath(acc, stns.map((s): Pt => [sg * (s[6]! - 0.02), s[7]! + 0.025, s[0]!]), 0.05, 12, c(7), 0.32, 0.12, true);
  }

  // Physical 3D beveled teak planks on raised wooden foredeck (z = 1.28..4.55)
  for (let p = -8; p <= 8; p++) {
    const px = p * 0.095;
    const zMax = Math.max(1.8, 4.72 - Math.abs(px) * 1.45);
    const len = zMax - 1.22;
    const zMid = 1.22 + len * 0.5;
    const yBase = 1.16 + ((zMid - 1.25) / 4.0) * 0.38;
    addBox(acc, px, yBase, zMid, 0.082, 0.024, len, c(p % 2 === 0 ? 6 : 13), 0.72, 0.04, -0.095, 0, 0);
  }

  // Transom closure (facing -Z aft) + inner stern bulwark
  const st = HULL_RAW[0]!;
  pushQuad(acc, [st[2]!, st[3]!, st[0]!], [-st[2]!, st[3]!, st[0]!], [-st[4]!, st[5]!, st[0]!], [st[4]!, st[5]!, st[0]!], c(2), 0.60, 0.08);
  pushQuad(acc, [st[4]!, st[5]!, st[0]!], [-st[4]!, st[5]!, st[0]!], [-st[6]!, st[7]!, st[0]!], [st[6]!, st[7]!, st[0]!], c(0), 0.36, 0.18);
  pushTri(acc, [0, st[1]!, st[0]!], [-st[2]!, st[3]!, st[0]!], [st[2]!, st[3]!, st[0]!], c(3), 0.64, 0.08);
  pushQuad(acc, [-(st[6]! - 0.08), st[8]!, st[0]!], [st[6]! - 0.08, st[8]!, st[0]!], [st[6]! - 0.04, st[7]!, st[0]!], [-(st[6]! - 0.04), st[7]!, st[0]!], c(8), 0.48, 0.06);

  // Smooth high-res Bulbous Bow + Bow Thruster Tunnel + Airfoil Kort Propulsion Nozzle + Stator Struts
  addLathe(
    acc,
    [0, -0.46, 4.22],
    'z',
    [[0, 0.01], [0.14, 0.23], [0.34, 0.29], [0.64, 0.26], [0.92, 0.18], [1.08, 0.09], [1.14, 0.01]],
    32,
    c(2),
    0.50,
    0.12
  );
  // Bow thruster tunnel + protective grille bars
  addCyl(acc, [-0.52, -0.34, 4.18], [0.52, -0.34, 4.18], 0.11, 0.11, 20, c(1), 0.55, 0.25);
  // High-res Kort nozzle with beveled aerodynamic ring
  addLathe(
    acc,
    [0, -0.62, -4.36],
    'z',
    [[-0.02, 0.37], [0.06, 0.355], [0.22, 0.355], [0.35, 0.375], [0.36, 0.425], [0.18, 0.435], [-0.02, 0.415], [-0.02, 0.37]],
    36,
    c(3),
    0.45,
    0.28
  );
  for (let a = 0; a < 4; a++) {
    const ang = (a * Math.PI) / 2 + Math.PI / 4;
    addCyl(acc, [0, -0.62, -4.18], [Math.cos(ang) * 0.36, -0.62 + Math.sin(ang) * 0.36, -4.18], 0.024, 0.022, 8, c(11), 0.38, 0.80);
  }

  // Balanced Spade Rudder + Breakwater Coaming + Windlass Housing + Forecastle Winch
  addBoxes(acc, [
    [0, 1.04, 1.12, 3.16, 0.28, 0.08, 0],
    [0, 1.20, 1.12, 3.18, 0.06, 0.12, 7],
    [0, 0.62, -4.74, 1.20, 0.18, 0.03, 4],
    [0, -0.78, -4.56, 0.10, 0.72, 0.48, 2],
    [0, -0.78, -4.56, 0.12, 0.14, 0.50, 3],
    [0, -1.10, -4.10, 0.14, 0.09, 1.28, 3],
    [0, -0.92, -3.50, 0.14, 0.34, 2.20, 2],
    [0, 1.62, 4.15, 0.86, 0.34, 0.48, 11],
    [0, 1.66, 4.15, 0.34, 0.38, 0.38, 15],
    [0, 1.50, 3.84, 0.24, 0.18, 0.22, 18],
    [0.36, 1.46, 3.35, 0.44, 0.12, 0.44, 0],
  ]);

  addCyls(acc, [
    [-0.95, 1.04, -4.74, 0.95, 1.04, -4.74, 0.09, 0.09, 20, 9],
    [0, -0.10, 5.36, 0, 1.94, 5.38, 0.058, 0.045, 14, 0],
    [0, 1.84, 5.32, 0, 1.84, 5.56, 0.06, 0.06, 14, 11],
    [0, 1.58, 5.20, 0, 2.40, 5.24, 0.02, 0.015, 10, 7],
    [0, -0.62, -3.40, 0, -0.62, -4.18, 0.08, 0.06, 18, 20],
    [-0.56, 1.66, 4.15, 0.56, 1.66, 4.15, 0.15, 0.15, 22, 9],
  ]);
  // Windlass brake handwheels + helical gypsy chain coils
  addHandwheel(acc, [-0.62, 1.72, 4.15], 'x', 0.16, 10, c(19));
  addHandwheel(acc, [0.62, 1.72, 4.15], 'x', 0.16, 10, c(19));
  addHelixCoil(acc, [-0.46, 1.56, 3.45], 'y', 0.18, 0.028, 0.24, 5.5, 32, 10, c(13), 0.86, 0.02, -0.04);
  addHelixCoil(acc, [0.46, 1.54, 3.15], 'y', 0.16, 0.025, 0.20, 5.0, 30, 10, c(13), 0.86, 0.02, -0.03);
  addHelixCoil(acc, [-0.52, 1.24, 0.72], 'y', 0.15, 0.018, 0.12, 4.0, 26, 8, c(18), 0.55, 0.08);
  addRailing(acc, [[-0.86, 1.67, 4.35], [-0.44, 1.77, 4.98], [0, 1.86, 5.32], [0.44, 1.77, 4.98], [0.86, 1.67, 4.35]], 0.30, c(10), 0.015, 2);

  // Port & Starboard symmetry details: Anchors + 3D Stud-Link Chains + Bilge Keel Gussets + Tire Fenders + Bollards
  for (const sg of [-1, 1]) {
    addBoxes(acc, [
      [sg * 0.36, 1.50, 3.88, 0.16, 0.14, 0.18, 11],
      [sg * 1.41, -0.32, -0.65, 0.14, 0.07, 3.30, 3, 0, 0, sg * 0.52],
      [sg * 1.62, 0.38, -0.10, 0.02, 0.03, 0.32, 4],
      [sg * 0.92, 1.06, 4.26, 0.12, 0.46, 0.14, 11, 0.12, 0, sg * 0.22],
      [sg * 0.96, 0.85, 4.22, 0.10, 0.16, 0.36, 11, 0.20, 0, sg * 0.25],
      [sg * 0.36, 0.32, 4.82, 0.02, 0.24, 0.04, 4],
      [sg * 1.38, 0.28, -4.40, 0.02, 0.22, 0.04, 4],
    ]);
    // Welded bilge keel bracket gussets
    for (let g = -5; g <= 5; g++) {
      addBox(acc, sg * 1.36, -0.27, -0.65 + g * 0.30, 0.10, 0.05, 0.03, c(3), 0.62, 0.14, 0, 0, sg * 0.52);
    }
    // Panama chock & hawse lip
    addCyl(acc, [sg * 0.58, 1.44, 3.05], [sg * 0.58, 1.68, 3.05], 0.06, 0.06, 20, c(7), 0.34, 0.30);
    // Sacrificial zinc anodes
    for (const az of [-3.6, -2.9, -2.1, -0.8, 1.2]) {
      addBox(acc, sg * 0.09, -0.84, az, 0.04, 0.08, 0.18, c(10), 0.28, 0.90);
    }
    addTorus(acc, [sg * 1.62, 0.38, -0.10], 'x', 0.11, 0.016, 26, 10, c(4), 0.35, 0.05);
    addTorus(acc, [sg * 0.88, 1.28, 4.30], 'x', 0.12, 0.03, 24, 10, c(11), 0.45, 0.78);
    // 28-Link 3D stud-link anchor chains from windlass gypsy across deck into hawse pipe
    addChain(acc, [sg * 0.84, 1.54, 4.24], [sg * 0.36, 1.60, 4.15], 24, 0.042, 0.013, c(11));
    // Hanging tire fenders with shackled chains
    for (const fz of [-3.4, -2.0, -0.6, 0.8, 2.2]) {
      const fx = fz > 1 ? 1.56 : 1.70;
      addTorus(acc, [sg * fx, 0.78, fz], 'x', 0.19, 0.075, 28, 14, c(12), 0.86, 0.04);
      addChain(acc, [sg * (fx - 0.04), 0.94, fz], [sg * (fx - 0.06), 1.18, fz], 6, 0.022, 0.008, c(9));
    }
    // Smooth twin-bitt mooring bollards with crossbars & spherical tops
    for (const [bx, by, bz] of [
      [sg * 1.24, 0.89, -4.10], [sg * 1.48, 0.89, -1.45],
      [sg * 1.38, 1.26, 2.15], [sg * 0.76, 1.46, 4.05],
    ] as const) {
      const ox = Math.sin(sg * 0.15) * 0.06, oz = Math.cos(sg * 0.15) * 0.06;
      addBox(acc, bx, by + 0.025, bz, 0.14, 0.05, 0.24, c(11), 0.45, 0.75, 0, sg * 0.15, 0);
      addCyls(acc, [
        [bx - ox, by + 0.04, bz - oz, bx - ox, by + 0.16, bz - oz, 0.028, 0.032, 18, 11],
        [bx + ox, by + 0.04, bz + oz, bx + ox, by + 0.16, bz + oz, 0.028, 0.032, 18, 11],
        [bx - ox * 1.45, by + 0.13, bz - oz * 1.45, bx + ox * 1.45, by + 0.13, bz + oz * 1.45, 0.014, 0.014, 12, 9],
      ]);
      addSphere(acc, [bx - ox, by + 0.16, bz - oz], 0.032, 14, 10, c(11), 0.42, 0.78);
      addSphere(acc, [bx + ox, by + 0.16, bz + oz], 0.032, 14, 10, c(11), 0.42, 0.78);
    }
  }
}

function buildSuperstructure(acc: MeshAcc, glassAcc: MeshAcc): void {
  addBoxes(acc, [
    [0, 1.72, 1.60, 2.14, 1.12, 2.16, 7],
    [0, 1.24, 1.60, 2.20, 0.24, 2.22, 0],
    [0, 2.26, 1.60, 2.22, 0.08, 2.24, 8],
    [0, 1.56, 0.38, 0.56, 0.42, 0.34, 8],
    [0, 2.45, 1.70, 2.00, 0.38, 1.72, 7],
    [0, 2.90, 1.18, 1.98, 0.58, 0.62, 7, -0.06, 0, 0],
    [0, 2.90, 1.50, 1.88, 0.52, 0.06, 1],
    [0, 2.72, 2.20, 1.44, 0.30, 0.34, 11],
    [0, 2.76, 1.82, 0.28, 0.36, 0.28, 12],
    [0, 2.92, 1.82, 0.24, 0.14, 0.06, 12],
    [0, 3.16, 1.82, 2.24, 0.10, 2.06, 7],
    [0, 3.24, 1.76, 2.06, 0.06, 1.86, 0],
    [-0.38, 3.36, 2.67, 0.16, 0.16, 0.02, 22, 0, 0, 0, 0.90],
    [0, 2.38, 0.14, 0.94, 1.48, 0.80, 0, -0.06, 0, 0],
    [0, 2.74, 0.12, 0.97, 0.26, 0.83, 15, -0.06, 0, 0],
    [0, 3.14, 0.10, 0.96, 0.14, 0.82, 11, -0.06, 0, 0],
    [0, 3.92, 1.80, 1.16, 0.07, 0.32, 9],
    [0, 4.62, 1.72, 1.82, 0.05, 0.07, 9],
    [0, 4.92, 1.68, 0.94, 0.04, 0.05, 9],
    [0, 5.26, 1.65, 0.13, 0.12, 0.13, 18, 0, 0, 0, 0.92],
    [0, 4.96, 1.68, 0.16, 0.11, 0.16, 4],
    [-0.92, 2.32, 0.18, 0.56, 0.06, 1.14, 11],
    [-0.92, 2.42, 0.18, 0.44, 0.16, 1.04, 7],
    [-0.92, 2.55, 0.12, 0.20, 0.18, 0.22, 11],
    [-0.92, 2.46, -0.38, 0.16, 0.22, 0.12, 11],
  ]);
  addCyls(acc, [
    [-1.12, 2.48, -0.30, -1.06, 2.48, 0.68, 0.08, 0.06, 18, 18],
    [-0.72, 2.48, -0.30, -0.78, 2.48, 0.68, 0.08, 0.06, 18, 18],
    [-0.64, 2.28, 0.52, -0.98, 2.98, 0.42, 0.05, 0.04, 14, 9],
  ]);

  addHandwheel(acc, [0, 2.92, 2.02], 'z', 0.11, 10, c(20));
  for (const lx of [-0.18, -0.14]) {
    addCyl(acc, [lx, 2.86, 2.08], [lx, 2.97, 2.13], 0.008, 0.008, 8, c(10), 0.2, 0.9);
    addSphere(acc, [lx, 2.97, 2.13], 0.018, 12, 8, c(19), 0.35, 0.2);
  }

  for (const mx of [-0.96, -0.48, 0, 0.48, 0.96]) {
    addBox(acc, mx, 2.86, 2.48, Math.abs(mx) > 0.9 ? 0.12 : 0.055, 0.52, 0.10, c(7), 0.30, 0.10, -0.10, 0, 0);
  }
  addTorus(acc, [0.24, 2.86, 2.48], 'z', 0.14, 0.012, 26, 10, c(10), 0.2, 0.9);
  for (const wx of [-0.72, -0.24, 0.24, 0.72]) {
    addBox(acc, wx, 2.86, 2.53, 0.016, 0.26, 0.018, c(12), 0.50, 0.20, -0.10, 0, 0.18);
    addCyl(acc, [wx, 3.09, 2.50], [wx - 0.05, 2.92, 2.52], 0.007, 0.007, 8, c(10), 0.28, 0.85);
  }
  addBox(glassAcc, 0, 2.86, 2.47, 1.88, 0.46, 0.03, c(14), 0.05, 0.65, -0.10, 0, 0);

  for (const sg of [-1, 1]) {
    addBoxes(acc, [
      [sg * 0.62, 2.04, 0.51, 0.34, 0.16, 0.04, 11],
      [sg * 0.30, 2.92, 2.20, 0.28, 0.17, 0.04, 17, -0.25, 0, 0, 0.80],
      [sg * 1.08, 1.68, 1.02, 0.08, 0.82, 0.48, 8],
      [sg * 1.10, 1.68, 1.02, 0.05, 0.74, 0.40, 1],
      [sg * 1.12, 1.68, 1.16, 0.03, 0.14, 0.05, 10],
      [sg * 0.65, 1.72, 0.50, 0.36, 0.42, 0.08, 19],
      [sg * 1.18, 2.28, 1.84, 0.46, 0.10, 0.88, 7],
      [sg * 1.36, 2.52, 2.02, 0.12, 0.14, 0.22, 11],
      [sg * 1.37, 2.52, 2.12, 0.09, 0.10, 0.06, sg < 0 ? 19 : 17, 0, 0, 0, 0.85],
      [sg * 0.80, 3.32, 1.24, 0.32, 0.08, 0.54, 11],
    ]);
    addHelixCoil(acc, [sg * 0.65, 1.72, 0.44], 'z', 0.12, 0.018, 0.05, 4, 24, 8, c(19), 0.72, 0.05);
    addHandwheel(acc, [sg * 1.13, 1.68, 1.02], 'x', 0.06, 6, c(10));

    addBox(glassAcc, sg * 0.97, 2.86, 1.94, 0.03, 0.44, 1.02, c(14), 0.05, 0.65);
    for (const sz of [1.50, 1.96, 2.42]) addBox(acc, sg * 0.98, 2.86, sz, 0.08, 0.50, 0.08, c(7), 0.30, 0.10);
    for (const pz of [1.52, 1.90, 2.28]) {
      addTorus(acc, [sg * 1.08, 1.84, pz], 'x', 0.12, 0.024, 28, 12, c(20), 0.22, 0.88);
      addCyl(acc, [sg * 1.06, 1.84, pz], [sg * 1.10, 1.84, pz], 0.10, 0.10, 22, c(14), 0.08, 0.30);
      for (let b = 0; b < 8; b++) {
        const ang = (b / 8) * Math.PI * 2;
        addSphere(acc, [sg * 1.10, 1.84 + Math.cos(ang) * 0.12, pz + Math.sin(ang) * 0.12], 0.012, 10, 8, c(20), 0.25, 0.9);
      }
    }
    for (let lv = 0; lv < 3; lv++) addBox(acc, sg * 0.48, 1.98 + lv * 0.12, 0.16, 0.03, 0.06, 0.44, c(11), 0.45, 0.72);
    addTorus(acc, [sg * 1.12, 1.94, 0.62], 'x', 0.17, 0.048, 32, 14, c(18), 0.45, 0.05, c(4));
    for (const rz of [1.12, 1.36]) addTorus(acc, [sg * 0.80, 3.45, rz], 'z', 0.175, 0.015, 24, 10, c(11), 0.50, 0.70);
    addStairs(acc, [sg * 1.32, 0.90, 0.35], [sg * 1.32, 2.28, 1.38], 0.32, 6, c(11), c(7));
    addRailing(acc, [[sg * 1.04, 2.33, 1.42], [sg * 1.38, 2.33, 1.42], [sg * 1.38, 2.33, 2.24], [sg * 1.04, 2.33, 2.24]], 0.34, c(7));
    addCyls(acc, [
      [sg * 1.12, 1.66, 1.38, sg * 1.12, 1.66, 2.35, 0.015, 0.015, 12, 10],
      [sg * 1.24, 2.33, 1.84, sg * 1.24, 2.68, 1.84, 0.04, 0.03, 16, 7],
      [sg * 0.80, 3.45, 0.96, sg * 0.80, 3.45, 1.52, 0.17, 0.17, 28, 4],
      [sg * 0.22, 3.15, 0.10, sg * 0.22, 3.68, 0.04, 0.10, 0.09, 20, 9],
      [sg * 0.22, 3.22, 0.10, sg * 0.22, 3.55, 0.06, 0.125, 0.125, 20, 11],
      [sg * 0.52, 3.25, 1.44, sg * 0.04, 4.52, 1.74, 0.052, 0.034, 16, 7],
      [sg * 0.45, 4.62, 1.72, sg * 1.16, 2.34, 1.70, 0.010, 0.010, 8, 11],
      [sg * 0.82, 3.27, 2.38, sg * 0.82, 4.18, 2.32, 0.016, 0.006, 12, 7],
      [sg * 0.82, 3.27, 1.05, sg * 0.82, 4.02, 0.95, 0.014, 0.006, 12, 7],
      [sg * -0.36, 3.65, 1.54, sg * 0.20, 4.10, 1.65, 0.015, 0.015, 10, 7],
    ]);
    addLathe(acc, [sg * 0.18, 3.30, 2.38], 'z', [[0, 0.015], [0.16, 0.02], [0.28, 0.045], [0.34, 0.075]], 20, c(10), 0.2, 0.9);
  }

  addLathe(acc, [0.56, 3.27, 2.02], 'y', [[0, 0.14], [0.10, 0.14], [0.14, 0.22], [0.28, 0.23], [0.38, 0.18], [0.44, 0.08], [0.46, 0.01]], 32, c(4), 0.20, 0.08);
  addRailing(acc, [[-0.98, 3.27, 0.90], [-0.98, 3.27, 2.58], [0.98, 3.27, 2.58], [0.98, 3.27, 0.90], [-0.98, 3.27, 0.90]], 0.34, c(7));
  addRailing(acc, [[-0.56, 3.95, 1.65], [-0.56, 3.95, 1.95], [0.56, 3.95, 1.95], [0.56, 3.95, 1.65]], 0.22, c(9), 0.010, 1);

  addCyls(acc, [
    [-0.56, 3.27, 2.15, -0.56, 3.44, 2.15, 0.11, 0.09, 20, 4],
    [-0.38, 3.36, 2.40, -0.38, 3.36, 2.66, 0.11, 0.12, 24, 9],
    [0.22, 3.38, 2.38, 0.22, 3.38, 2.64, 0.04, 0.015, 14, 10],
    [0.34, 3.38, 2.38, 0.34, 3.38, 2.60, 0.035, 0.015, 14, 10],
    [0, 3.25, 1.92, 0, 5.26, 1.65, 0.088, 0.042, 20, 7],
    [-0.36, 3.65, 1.54, 0.36, 3.65, 1.54, 0.025, 0.025, 12, 7],
    [-0.20, 4.10, 1.65, 0.20, 4.10, 1.65, 0.022, 0.022, 12, 7],
    [0, 5.24, 1.65, 0, 5.56, 1.63, 0.018, 0.005, 12, 10],
    [0, 5.12, 1.66, 0, 1.88, 5.34, 0.012, 0.012, 8, 11],
  ]);
  addLadder(acc, [0, 1.65, -0.32], [0, 3.12, -0.34], 0.30, 6, c(7));
  addLadder(acc, [0, 3.28, 2.02], [0, 4.86, 1.76], 0.24, 7, c(9));
}

function buildTrawlerGear(acc: MeshAcc, craneAcc: MeshAcc, drumAcc: MeshAcc): void {
  for (const sg of [-1, 1]) {
    const tx = sg * 3.30, ty = 3.60, tz = -0.10, wx = sg * 0.76, wz = -0.78;
    addBoxes(acc, [
      [sg * 1.05, 2.18, 1.18, 0.14, 0.18, 0.18, 11],
      [tx, ty - 0.12, tz, 0.08, 0.14, 0.10, 18],
      [tx, ty - 0.84, tz, 0.26, 0.08, 0.34, 11],
      [tx, ty - 0.84, tz + 0.06, 0.05, 0.22, 0.24, 18],
      [wx, 1.06, wz, 0.72, 0.36, 0.68, 11],
      [wx - sg * 0.28, 1.18, wz, 0.08, 0.56, 0.58, 0],
      [wx + sg * 0.28, 1.18, wz, 0.08, 0.56, 0.58, 0],
      [wx, 1.22, wz, 0.18, 0.44, 0.44, 15],
      [sg * 1.44, 0.98, -4.08, 0.28, 0.16, 0.72, 11],
      [sg * 1.06, 3.24, -4.34, 0.12, 0.26, 0.18, 11],
      [sg * 0.52, 3.36, -4.22, 0.22, 0.12, 0.14, 11, 0.55, 0, 0],
      [sg * 0.52, 3.32, -4.16, 0.18, 0.08, 0.02, 22, 0.55, 0, 0, 0.88],
      [sg * 1.56, 1.12, -4.60, 0.10, 0.76, 0.48, 18, 0.08, 0, 0],
      [sg * 1.61, 1.12, -4.60, 0.04, 0.70, 0.07, 11, 0.08, 0, 0],
      [sg * 1.56, 0.73, -4.62, 0.14, 0.07, 0.50, 11, 0.08, 0, 0],
      [sg * 1.04, 1.32, -3.82, 0.14, 0.72, 0.58, 11],
    ]);
    // High-resolution 3D helical steel warp wire wound across both trawl winch drums!
    addHelixCoil(acc, [wx, 1.22, wz], 'x', 0.21, 0.015, 0.46, 20, 32, 10, c(9), 0.34, 0.84);
    addHelixCoil(acc, [wx, 1.22, wz], 'x', 0.238, 0.014, 0.44, 19, 32, 10, c(10), 0.28, 0.88);
    addHandwheel(acc, [wx, 1.22, wz + 0.30], 'z', 0.14, 8, c(18));

    addCyls(acc, [
      [sg * 1.04, 2.18, 1.18, tx, ty, tz, 0.072, 0.032, 18, 9],
      [sg * 0.82, 4.62, 1.72, tx, ty, tz, 0.013, 0.013, 8, 11],
      [sg * 0.45, 4.10, 1.72, sg * 2.18, 2.89, 0.54, 0.011, 0.011, 8, 11],
      [sg * 1.24, 1.24, 2.85, tx, ty, tz, 0.011, 0.011, 8, 11],
      [sg * 1.56, 1.10, -2.20, tx, ty, tz, 0.011, 0.011, 8, 11],
      [tx, ty - 0.18, tz, tx, ty - 0.74, tz, 0.010, 0.010, 8, 11],
      [wx + sg * 0.33, 1.22, wz, wx + sg * 0.48, 1.22, wz, 0.14, 0.12, 20, 20],
      [wx, 1.38, wz - 0.24, sg * 1.06, 3.22, -4.32, 0.015, 0.015, 8, 9],
      [sg * 1.44, 1.04, -4.08, sg * 1.12, 3.52, -4.36, 0.115, 0.092, 18, 7],
      [sg * 1.42, 1.04, -3.54, sg * 1.12, 3.42, -4.33, 0.065, 0.052, 16, 9],
      [sg * 0.99, 3.22, -4.34, sg * 1.13, 3.22, -4.34, 0.10, 0.10, 20, 18],
      [sg * 1.06, 3.12, -4.34, sg * 1.56, 1.48, -4.58, 0.014, 0.014, 8, 11],
    ]);
    addChain(acc, [sg * 1.50, 1.30, -4.60], [sg * 1.34, 1.42, -4.46], 7, 0.025, 0.009, c(9));
  }

  for (const sx of [-0.45, 0.45]) for (const sz of [-1.35, -2.75]) addBox(acc, sx, 1.12, sz, 0.08, 0.14, 0.06, c(10), 0.25, 0.88);
  for (const dx of [-0.68, -0.22, 0.22, 0.68]) {
    addBox(acc, dx, 1.24, -1.33, 0.06, 0.05, 0.05, c(18), 0.4, 0.5);
    addBox(acc, dx, 1.24, -2.77, 0.06, 0.05, 0.05, c(18), 0.4, 0.5);
  }
  addBoxes(acc, [
    [0, 1.16, -0.78, 0.28, 0.56, 0.26, 11],
    [0, 1.02, -2.05, 1.38, 0.30, 1.38, 0],
    [0, 1.19, -2.05, 1.46, 0.07, 1.44, 9],
    [0, 1.24, -2.05, 1.26, 0.04, 1.26, 11],
    [0, 3.52, -4.36, 2.52, 0.24, 0.26, 7],
    [0, 3.54, -4.36, 0.96, 0.26, 0.28, 0],
    [0, 3.28, -4.36, 0.12, 0.24, 0.18, 11],
  ]);
  addTubePath(acc, [[-0.08, 1.36, -0.78], [-0.28, 1.08, -0.82], [-0.52, 1.02, -0.80], [-0.68, 1.14, -0.78]], 0.018, 12, c(12), 0.65, 0.15);
  addTubePath(acc, [[0.08, 1.36, -0.78], [0.28, 1.08, -0.82], [0.52, 1.02, -0.80], [0.68, 1.14, -0.78]], 0.018, 12, c(12), 0.65, 0.15);
  addTubePath(acc, [[-0.10, 1.30, -0.84], [-0.84, 0.96, -1.12], [-1.22, 1.18, -1.60]], 0.02, 12, c(18), 0.45, 0.25);

  addCyls(acc, [
    [-0.07, 1.44, -0.78, -0.07, 1.62, -0.74, 0.014, 0.014, 10, 18],
    [ 0.00, 1.44, -0.78,  0.00, 1.62, -0.74, 0.014, 0.014, 10, 15],
    [ 0.07, 1.44, -0.78,  0.07, 1.62, -0.74, 0.014, 0.014, 10, 19],
    [-1.22, 0.88, -1.65, -1.22, 1.65, -1.65, 0.15, 0.13, 28, 15],
    [-1.18, 1.52, -3.82, 1.18, 1.52, -3.82, 0.16, 0.16, 24, 9],
  ]);

  // Articulated knuckle-boom crane pivoted around deck pedestal [-1.22, 1.65, -1.65]
  addTorus(craneAcc, [0, 0, 0], 'y', 0.16, 0.03, 28, 12, c(11), 0.42, 0.80);
  for (let b = 0; b < 20; b++) {
    const ang = (b / 20) * Math.PI * 2;
    addSphere(craneAcc, [Math.cos(ang) * 0.16, 0.025, Math.sin(ang) * 0.16], 0.012, 10, 8, c(10), 0.25, 0.9);
  }
  addPipe(craneAcc, [[0, 0.03, 0], [0.60, 0.87, -0.53], [1.30, 0.47, -0.90]], 0.075, 22, c(18), 0.38, 0.35);
  addTubePath(craneAcc, [[0.06, 0.06, -0.04], [0.36, 0.62, -0.34], [0.62, 0.93, -0.55], [0.96, 0.72, -0.72], [1.26, 0.51, -0.88]], 0.016, 12, c(12), 0.65, 0.1);
  addCyls(craneAcc, [
    [0.12, -0.17, -0.05, 0.40, 0.50, -0.31, 0.035, 0.025, 18, 10],
    [1.30, 0.47, -0.90, 1.30, 0.03, -0.90, 0.012, 0.012, 12, 11],
  ]);
  addBox(craneAcc, 1.30, -0.03, -0.90, 0.11, 0.14, 0.11, c(11), 0.42, 0.75);
  addTorus(craneAcc, [1.30, -0.13, -0.90], 'x', 0.045, 0.014, 20, 10, c(10), 0.28, 0.88);

  // Catch totes with moulded corner ribs, rope handles & sculpted silver fish catch!
  for (const [cx, cy, cz, ci, filled] of [
    [-0.96, 1.01, -2.80, 15, 0], [-0.96, 1.27, -2.80, 4, 1],
    [0.98, 1.01, -2.45, 15, 0], [0.98, 1.27, -2.45, 15, 1],
    [0.98, 1.01, -3.12, 4, 1], [-0.96, 1.01, -3.45, 15, 0],
    [-0.96, 1.27, -3.45, 4, 1], [0.34, 1.01, -3.16, 4, 1],
    [-0.28, 1.01, -3.16, 15, 1],
  ] as const) {
    addBox(acc, cx, cy, cz, 0.48, 0.22, 0.66, c(ci), 0.44, 0.06);
    addBox(acc, cx, cy + 0.10, cz, 0.52, 0.05, 0.70, c(ci), 0.40, 0.08);
    if (filled) {
      addBox(acc, cx, cy + 0.13, cz, 0.42, 0.03, 0.58, c(21), 0.26, 0.45);
      for (const fz of [-0.14, 0.10]) {
        addLathe(acc, [cx - 0.16, cy + 0.155, cz + fz], 'x', [[0, 0.01], [0.06, 0.035], [0.22, 0.042], [0.31, 0.015], [0.34, 0.005]], 14, c(21), 0.18, 0.65);
      }
    }
  }

  // High-res Rotating Ribbed Stern Trawl Net Drum + Outward Fluted Net Wraps + Planetary Gearbox
  for (let r = -4; r <= 4; r++) {
    addCyl(drumAcc, [r * 0.20 - 0.09, 0, 0], [r * 0.20 + 0.09, 0, 0], 0.37, 0.37, 36, c(r % 2 === 0 ? 15 : 16), 0.68, 0.12);
    if (Math.abs(r) < 4) {
      addLathe(
        drumAcc,
        [r * 0.20 - 0.06, 0, 0],
        'x',
        [[0, 0.37], [0.02, 0.415], [0.06, 0.43], [0.10, 0.415], [0.12, 0.37]],
        32,
        c(23),
        0.86,
        0.05
      );
    }
  }
  for (const fx of [-0.92, 0.92]) {
    addTorus(drumAcc, [fx, 0, 0], 'x', 0.40, 0.03, 32, 12, c(18), 0.35, 0.40);
    addBox(drumAcc, fx, 0, 0, 0.03, 0.78, 0.06, c(18), 0.35, 0.40);
    addBox(drumAcc, fx, 0, 0, 0.03, 0.06, 0.78, c(4), 0.32, 0.20);
  }

  // High-Res Diamond Trawl Net + Spherical Buoy Floats billowing over stern transom
  const nCols = 16;
  for (let u = 0; u < nCols; u++) {
    const x = -0.84 + (u / (nCols - 1)) * 1.68;
    const xEnd = x * 0.68;
    const yMid = 1.18 + Math.sin((u / (nCols - 1)) * Math.PI) * 0.08;
    addPipe(acc, [[x, 1.56, -4.16], [x * 0.85, yMid, -4.42], [xEnd, 1.06, -4.74]], 0.013, 10, c(23), 0.88, 0.04);
    if (u % 2 === 0) {
      addSphere(acc, [x * 0.85, yMid + 0.04, -4.42], 0.048, 18, 12, c(u % 4 === 0 ? 18 : 15), 0.32, 0.15);
    }
    if (u < nCols - 1) {
      const x2 = -0.84 + ((u + 1) / (nCols - 1)) * 1.68;
      addCyl(acc, [x, 1.56, -4.16], [x2 * 0.85, 1.22, -4.42], 0.009, 0.009, 8, c(23), 0.88, 0.04);
      addCyl(acc, [x2, 1.56, -4.16], [x * 0.85, 1.22, -4.42], 0.009, 0.009, 8, c(23), 0.88, 0.04);
      addCyl(acc, [x * 0.85, 1.22, -4.42], [x2 * 0.68, 1.06, -4.74], 0.009, 0.009, 8, c(23), 0.88, 0.04);
    }
  }
}

function buildPropeller(propAcc: MeshAcc): void {
  addLathe(propAcc, [0, 0, -0.06], 'z', [[0, 0.11], [0.09, 0.10], [0.18, 0.06], [0.24, 0.01]], 28, c(20), 0.20, 0.92);
  // 5-Blade Skewed Bronze Kaplan Airfoil Blades
  for (let i = 0; i < 5; i++) {
    const baseAng = (i * Math.PI * 2) / 5;
    const grid: Pt[][] = [];
    const rStations = 8;
    const chordPts = 14;
    for (let rs = 0; rs < rStations; rs++) {
      const rt = rs / (rStations - 1);
      const rad = 0.08 + rt * 0.23;
      const chord = 0.085 + Math.sin(rt * Math.PI) * 0.065;
      const pitchAng = 0.45 - rt * 0.18;
      const skewAng = baseAng + rt * 0.28;
      const cx = Math.cos(skewAng) * rad, cy = Math.sin(skewAng) * rad;
      const rx = -Math.sin(skewAng), ry = Math.cos(skewAng);
      const ring: Pt[] = [];
      for (let cp = 0; cp < chordPts; cp++) {
        const theta = (cp / chordPts) * Math.PI * 2;
        const u = Math.cos(theta) * chord * 0.5;
        const v = Math.sin(theta) * chord * 0.12 * (1 - rt * 0.45);
        const cu = u * Math.cos(pitchAng) - v * Math.sin(pitchAng);
        const cz = u * Math.sin(pitchAng) + v * Math.cos(pitchAng);
        ring.push([cx + rx * cu, cy + ry * cu, cz]);
      }
      grid.push(ring);
    }
    pushSmoothGrid(propAcc, grid, false, true, c(20), 0.20, 0.92);
  }
}

export function createShipAssembly(): ShipAssembly {
  const hullAcc = makeAcc(112000, 480000);
  const glassAcc = makeAcc(128, 144);
  const radarAcc = makeAcc(256, 768);
  const propAcc = makeAcc(1024, 4096);
  const craneAcc = makeAcc(4096, 20000);
  const drumAcc = makeAcc(4096, 20000);
  const flagAcc = makeAcc(96, 128);
  buildHull(hullAcc);
  buildSuperstructure(hullAcc, glassAcc);
  buildTrawlerGear(hullAcc, craneAcc, drumAcc);

  addBoxes(radarAcc, [
    [0, 0.08, 0, 0.18, 0.14, 0.18, 7],
    [0, 0.18, 0, 1.32, 0.10, 0.15, 4],
    [0, 0.18, 0.08, 1.08, 0.05, 0.02, 17, 0, 0, 0, 0.45],
  ]);
  addCyl(radarAcc, [0, 0.01, 0], [0, 0.14, 0], 0.11, 0.09, 20, c(8), 0.32, 0.65);

  buildPropeller(propAcc);

  addBox(flagAcc, 0, 0, -0.16, 0.02, 0.18, 0.32, c(15), 0.50, 0.05);
  addBox(flagAcc, 0, 0, -0.24, 0.022, 0.07, 0.16, c(18), 0.45, 0.05);

  const hull = toSubMesh(hullAcc, [0, 0, 0]);
  const radar = toSubMesh(radarAcc, [0, 3.96, 1.80]);
  const propeller = toSubMesh(propAcc, [0, -0.62, -4.18]);
  const crane = toSubMesh(craneAcc, [-1.22, 1.65, -1.65]);
  const netDrum = toSubMesh(drumAcc, [0, 1.52, -3.82]);
  const flag = toSubMesh(flagAcc, [0, 2.26, 5.22]);
  const glass = toSubMesh(glassAcc, [0, 0, 0]);

  return {
    hull, radar, propeller, crane, netDrum, flag, glass,
    stats: {
      partCount: hullAcc.parts + radarAcc.parts + propAcc.parts + craneAcc.parts + drumAcc.parts + flagAcc.parts + glassAcc.parts,
      vertexCount: (hull.positions.length + radar.positions.length + propeller.positions.length + crane.positions.length + netDrum.positions.length + flag.positions.length + glass.positions.length) / 3,
      triangleCount: (hull.indices.length + radar.indices.length + propeller.indices.length + crane.indices.length + netDrum.indices.length + flag.indices.length + glass.indices.length) / 3,
    },
  };
}
