import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { extrudeOutline, rectOutline, circleOutline, simplify, chaikin, dedupe, signedArea2, selfIntersects } from '../src/core/shape';
import { boolean, meshVolume, nonManifoldEdges } from '../src/core/csg';
import { createPrimitive } from '../src/core/primitives';
import { V2 } from '../src/core/vec';

const area = (p: V2[]) => Math.abs(signedArea2(p)) / 2;
const bounds = (m: { verts: number[][] }) => {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const v of m.verts) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], v[i]); hi[i] = Math.max(hi[i], v[i]); }
  return { lo, hi };
};

describe('outlines', () => {
  it('rectangle and rounded rectangle', () => {
    const r = rectOutline([2, 1], [-1, -1]);
    expect(r).toHaveLength(4);
    expect(area(r)).toBeCloseTo(6);
    const rr = rectOutline([0, 0], [2, 2], 1, 8);
    // fully rounded square = circle of radius 1
    expect(area(rr)).toBeGreaterThan(3);
    expect(area(rr)).toBeLessThan(Math.PI);
  });

  it('circle area approaches πr²', () => {
    expect(area(circleOutline([1, 1], 2, 128))).toBeCloseTo(Math.PI * 4, 1);
    expect(circleOutline([0, 0], 1, 2)).toHaveLength(3);
  });

  it('simplify keeps corners of a noisy square and drops the jitter', () => {
    const p: V2[] = [];
    const side = (a: V2, b: V2) => { for (let i = 0; i < 25; i++) { const t = i / 25; p.push([a[0] + (b[0] - a[0]) * t + (i % 2 ? 0.003 : -0.003), a[1] + (b[1] - a[1]) * t]); } };
    side([0, 0], [1, 0]); side([1, 0], [1, 1]); side([1, 1], [0, 1]); side([0, 1], [0, 0]);
    const s = simplify(p, 0.02);
    expect(s.length).toBeGreaterThanOrEqual(4);
    expect(s.length).toBeLessThanOrEqual(6);
    expect(area(s)).toBeCloseTo(1, 1);
  });

  it('chaikin rounds and doubles points', () => {
    const sq: V2[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
    const c = chaikin(sq, 2);
    expect(c).toHaveLength(16);
    expect(area(c)).toBeLessThan(1);
    expect(area(c)).toBeGreaterThan(0.7);
  });

  it('dedupe drops repeats and the closing point', () => {
    expect(dedupe([[0, 0], [0, 0], [1, 0], [1, 1], [0, 0]], 1e-6)).toHaveLength(3);
  });

  it('detects self intersection', () => {
    expect(selfIntersects([[0, 0], [1, 1], [1, 0], [0, 1]])).toBe(true);
    expect(selfIntersects([[0, 0], [1, 0], [1, 1], [0, 1]])).toBe(false);
  });
});

describe('extrudeOutline', () => {
  const L: V2[] = [[0, 0], [2, 0], [2, 1], [1, 1], [1, 2], [0, 2]]; // L shape, area 3

  it('makes a closed solid with volume = area × depth, either winding', () => {
    for (const o of [L, L.slice().reverse()]) {
      const m = extrudeOutline(o, { depth: 0.5 });
      expect(nonManifoldEdges(m)).toBe(0);
      expect(meshVolume(m)).toBeCloseTo(1.5, 6);
      expect(m.faces).toHaveLength(2 + L.length);
    }
  });

  it('extrudes along +Y with the outline in XZ (b → −Z)', () => {
    const m = extrudeOutline([[0, 0], [1, 0], [1, 2], [0, 2]], { depth: 3 });
    const b = bounds(m);
    expect(b.lo).toEqual([0, 0, -2]);
    expect(b.hi).toEqual([1, 3, 0]);
  });

  it('negative depth goes down and stays outward-facing', () => {
    const m = extrudeOutline(L, { depth: -2 });
    expect(meshVolume(m)).toBeCloseTo(6, 6);
    const b = bounds(m);
    expect(b.lo[1]).toBeCloseTo(-2);
    expect(b.hi[1]).toBeCloseTo(0);
  });

  it('centred and offset', () => {
    const m = extrudeOutline(L, { depth: 2, centered: true, offset: 0.5 });
    const b = bounds(m);
    expect(b.lo[1]).toBeCloseTo(-0.5);
    expect(b.hi[1]).toBeCloseTo(1.5);
    expect(meshVolume(m)).toBeCloseTo(6, 6);
  });

  it('taper 0 makes a pyramid / cone', () => {
    const sq = rectOutline([-1, -1], [1, 1]);
    const m = extrudeOutline(sq, { depth: 3, taper: 0 });
    expect(nonManifoldEdges(m)).toBe(0);
    expect(meshVolume(m)).toBeCloseTo(4, 6); // 1/3 · 4 · 3
  });

  it('tapered frustum volume', () => {
    const sq = rectOutline([-1, -1], [1, 1]);
    const m = extrudeOutline(sq, { depth: 1, taper: 0.5 });
    // h/3 (A1 + A2 + √(A1A2)) = 1/3 (4 + 1 + 2)
    expect(meshVolume(m)).toBeCloseTo(7 / 3, 6);
  });

  it('zero depth gives a single flat face', () => {
    const m = extrudeOutline(L, { depth: 0 });
    expect(m.faces).toHaveLength(1);
    expect(m.faces[0].v).toHaveLength(L.length);
  });

  it('marks seams and gives the walls UVs', () => {
    const m = extrudeOutline(circleOutline([0, 0], 1, 12), { depth: 1 });
    expect(m.seams.size).toBe(12 * 2 + 1);
    for (const f of m.faces) for (const uv of f.uv) { expect(uv[0]).toBeGreaterThanOrEqual(-1e-9); expect(uv[0]).toBeLessThanOrEqual(1 + 1e-9); }
  });

  it('works as a boolean cutter (hole through a cube)', () => {
    const cube = createPrimitive('cube', { size: 2 });
    const cutter = extrudeOutline(rectOutline([-0.5, -0.5], [0.5, 0.5]), { depth: -3, offset: 1.5 });
    const r = boolean(cube, cutter, 'difference', { matrix: new THREE.Matrix4() });
    expect(nonManifoldEdges(r)).toBe(0);
    expect(meshVolume(r)).toBeCloseTo(8 - 2, 4);
  });
});
