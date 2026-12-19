import { describe, it, expect } from 'vitest';
import { sketchRegions, extrudeRegions, traceMask, SketchStroke } from '../src/core/sketch';
import { circleOutline, signedArea2 } from '../src/core/shape';
import { meshVolume, nonManifoldEdges } from '../src/core/csg';
import { V2 } from '../src/core/vec';

const line = (a: V2, b: V2, r: number, n = 20): SketchStroke => ({
  pts: Array.from({ length: n + 1 }, (_, i) => [a[0] + ((b[0] - a[0]) * i) / n, a[1] + ((b[1] - a[1]) * i) / n] as V2),
  r: Array(n + 1).fill(r), closed: false, erase: false,
});
const loop = (c: V2, R: number, r: number): SketchStroke => { const p = circleOutline(c, R, 64); return { pts: p, r: p.map(() => r), closed: true, erase: false }; };
const area = (p: V2[]) => Math.abs(signedArea2(p)) / 2;

describe('traceMask', () => {
  it('outer loops are CCW, holes CW, diagonal cells stay apart', () => {
    // 3×3 ring
    const g = new Uint8Array([1, 1, 1, 1, 0, 1, 1, 1, 1]);
    const l = traceMask(g, 3, 3);
    expect(l).toHaveLength(2);
    const areas = l.map((q) => signedArea2(q as V2[]) / 2).sort((a, b) => a - b);
    expect(areas).toEqual([-1, 9]);
    const d = traceMask(new Uint8Array([1, 0, 0, 1]), 2, 2);
    expect(d).toHaveLength(2);
  });
});

describe('sketchRegions', () => {
  it('a straight stroke becomes a capsule of the right size', () => {
    const r = sketchRegions([line([0, 0], [4, 0], 0.25)], { smooth: 0 });
    expect(r).toHaveLength(1);
    expect(r[0].holes).toHaveLength(0);
    // 4 × 0.5 strip plus two half discs
    expect(area(r[0].outer)).toBeCloseTo(4 * 0.5 + Math.PI * 0.0625, 1);
  });

  it('crossing strokes merge into one piece', () => {
    const r = sketchRegions([line([0, 0], [4, 0], 0.2), line([2, -2], [2, 2], 0.2)]);
    expect(r).toHaveLength(1);
  });

  it('separate strokes stay separate', () => {
    expect(sketchRegions([line([0, 0], [1, 0], 0.1), line([0, 2], [1, 2], 0.1)])).toHaveLength(2);
  });

  it('an open circle drawn as a line has a hole; a closed loop is filled', () => {
    const ring = loop([0, 0], 2, 0.2);
    const open = sketchRegions([{ ...ring, closed: false, pts: [...ring.pts, ring.pts[0]], r: [...ring.r, 0.2] }]);
    expect(open).toHaveLength(1);
    expect(open[0].holes).toHaveLength(1);
    const filled = sketchRegions([ring]);
    expect(filled[0].holes).toHaveLength(0);
    expect(area(filled[0].outer)).toBeCloseTo(Math.PI * 2.2 * 2.2, 0);
  });

  it('the eraser cuts strokes apart', () => {
    const strokes = [line([0, 0], [4, 0], 0.2), { ...line([2, -1], [2, 1], 0.4), erase: true }];
    expect(sketchRegions(strokes)).toHaveLength(2);
  });

  it('width scale thickens lines', () => {
    const a = area(sketchRegions([line([0, 0], [4, 0], 0.1)], { widthScale: 1 })[0].outer);
    const b = area(sketchRegions([line([0, 0], [4, 0], 0.1)], { widthScale: 3 })[0].outer);
    expect(b / a).toBeGreaterThan(2.5);
  });

  it('pressure varies the width', () => {
    const s = line([0, 0], [4, 0], 0.1);
    s.r = s.r.map((_, i) => 0.05 + i * 0.02);
    const r = sketchRegions([s], { smooth: 0 });
    let left = 0, right = 0;
    for (const p of r[0].outer) { if (p[0] < 1) left = Math.max(left, Math.abs(p[1])); if (p[0] > 3) right = Math.max(right, Math.abs(p[1])); }
    expect(right).toBeGreaterThan(left * 2);
  });
});

describe('extrudeRegions', () => {
  it('a ring (region with a hole) extrudes into a closed solid', () => {
    const outer = circleOutline([0, 0], 2, 48), hole = circleOutline([0, 0], 1, 48).reverse();
    const m = extrudeRegions([{ outer, holes: [hole] }], { depth: 0.5 });
    expect(nonManifoldEdges(m)).toBe(0);
    expect(meshVolume(m)).toBeCloseTo((area(outer) - area(hole)) * 0.5, 6);
  });

  it('negative depth, offset and several regions', () => {
    const a = circleOutline([0, 0], 1, 16), b = circleOutline([5, 0], 1, 16);
    const m = extrudeRegions([{ outer: a, holes: [] }, { outer: b, holes: [] }], { depth: -2, offset: 0.1 });
    expect(nonManifoldEdges(m)).toBe(0);
    expect(meshVolume(m)).toBeCloseTo(2 * area(a) * 2, 6);
    const ys = m.verts.map((v) => v[1]);
    expect(Math.min(...ys)).toBeCloseTo(-1.9);
    expect(Math.max(...ys)).toBeCloseTo(0.1);
  });

  it('a traced scribble extrudes watertight', () => {
    const strokes: SketchStroke[] = [line([0, 0], [3, 1], 0.15), line([3, 1], [0, 2], 0.3), loop([1, 1], 0.6, 0.05), line([-1, -1], [4, 3], 0.1)];
    const m = extrudeRegions(sketchRegions(strokes, { smooth: 2 }), { depth: 0.3 });
    expect(m.faces.length).toBeGreaterThan(10);
    expect(nonManifoldEdges(m)).toBe(0);
    expect(meshVolume(m)).toBeGreaterThan(0);
  });
});
