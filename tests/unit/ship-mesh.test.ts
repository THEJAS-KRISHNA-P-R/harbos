import test from 'node:test';
import assert from 'node:assert/strict';
import { createShipAssembly } from '../../src/web/app/components/ship3d/shipMeshBuilder.ts';

test('createShipAssembly produces valid multi-part geometry with unit normals and bounded indices', () => {
  const ship = createShipAssembly();

  assert.ok(ship.stats.partCount >= 900, `expected >= 900 distinct vessel parts, got ${ship.stats.partCount}`);
  assert.ok(ship.stats.triangleCount >= 140000, `expected >= 140000 triangles (10x detail), got ${ship.stats.triangleCount}`);

  for (const [name, sub] of [
    ['hull', ship.hull],
    ['radar', ship.radar],
    ['propeller', ship.propeller],
    ['crane', ship.crane],
    ['netDrum', ship.netDrum],
    ['flag', ship.flag],
    ['glass', ship.glass],
  ] as const) {
    const vertCount = sub.positions.length / 3;
    assert.equal(sub.normals.length, sub.positions.length, `${name} normal length matches positions`);
    assert.equal(sub.colors.length, sub.positions.length, `${name} color length matches positions`);
    assert.equal(sub.matProps.length, sub.positions.length, `${name} matProps length matches positions`);
    assert.equal(sub.indices.length % 3, 0, `${name} indices form complete triangles`);
    assert.ok(vertCount > 0 && vertCount <= 250000, `${name} vertex buffer non-empty and bounded`);

    for (let i = 0; i < sub.indices.length; i++) {
      const idx = sub.indices[i]!;
      assert.ok(idx < vertCount, `${name} index ${idx} < ${vertCount}`);
    }
    for (let i = 0; i < sub.positions.length; i++) {
      assert.ok(Number.isFinite(sub.positions[i]!), `${name} position is finite`);
      assert.ok(Number.isFinite(sub.normals[i]!), `${name} normal is finite`);
      assert.ok(sub.colors[i]! >= 0 && sub.colors[i]! <= 1, `${name} color channel in [0,1]`);
      assert.ok(sub.matProps[i]! >= 0 && sub.matProps[i]! <= 1, `${name} matProp in [0,1]`);
    }
    for (let i = 0; i < sub.normals.length; i += 3) {
      const nLen = Math.hypot(sub.normals[i]!, sub.normals[i + 1]!, sub.normals[i + 2]!);
      assert.ok(Math.abs(nLen - 1) < 1e-3, `${name} normal ${i / 3} is unit length`);
    }
  }

  // Verify netDrum cylindrical barrel normals point radially outward (dot(pos_yz, norm_yz) > 0)
  for (let i = 0; i < ship.netDrum.positions.length; i += 3) {
    const x = ship.netDrum.positions[i]!, y = ship.netDrum.positions[i + 1]!, z = ship.netDrum.positions[i + 2]!;
    const nx = ship.netDrum.normals[i]!, ny = ship.netDrum.normals[i + 1]!, nz = ship.netDrum.normals[i + 2]!;
    if (Math.abs(x) < 0.88 && Math.hypot(y, z) > 0.3 && Math.abs(nx) < 0.5) {
      assert.ok(y * ny + z * nz > 0, `netDrum barrel vertex ${i / 3} normal points outward`);
    }
  }

  // Verify main working deck & foredeck surface normals point strictly upward (+Y) and stern transom faces astern (-Z)
  let deckUpTris = 0;
  let transomAftTris = 0;
  for (let i = 0; i < ship.hull.indices.length; i += 3) {
    const ia = ship.hull.indices[i]! * 3, ib = ship.hull.indices[i + 1]! * 3, ic = ship.hull.indices[i + 2]! * 3;
    const cy = (ship.hull.positions[ia + 1]! + ship.hull.positions[ib + 1]! + ship.hull.positions[ic + 1]!) / 3;
    const cz = (ship.hull.positions[ia + 2]! + ship.hull.positions[ib + 2]! + ship.hull.positions[ic + 2]!) / 3;
    const ny = ship.hull.normals[ia + 1]!, nz = ship.hull.normals[ia + 2]!;
    if (Math.abs(ny) > 0.92 && cy > 0.85 && cy < 1.60 && cz < 4.5 && cz > -4.6) {
      if (ny > 0.9) deckUpTris++;
    }
    if (Math.abs(nz + 1) < 0.05 && cz < -4.70 && cy < 1.1) transomAftTris++;
  }
  assert.ok(deckUpTris >= 40, `expected >= 40 upward deck triangles, got ${deckUpTris}`);
  assert.ok(transomAftTris >= 4, `expected >= 4 astern transom triangles, got ${transomAftTris}`);
});
