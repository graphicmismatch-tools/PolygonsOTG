import { describe, it, expect } from 'vitest';
import { createPrimitive } from '../src/core/primitives';
import { Mesh } from '../src/core/mesh';
import * as ops from '../src/core/ops';
import { evaluate, newModifier, arrayMod, solidify, deform } from '../src/core/modifiers';
import { cross, dot, sub, avg3 } from '../src/core/vec';

const closed = (m: Mesh) => m.edges.every((e) => e.faces.length === 2);
const consistent = (m: Mesh) => {
  const d = new Map<string, number>();
  for (const f of m.faces) for (let i = 0; i < f.v.length; i++) { const k = `${f.v[i]}>${f.v[(i + 1) % f.v.length]}`; d.set(k, (d.get(k) ?? 0) + 1); }
  return [...d.values()].every((c) => c === 1);
};
const volume = (m: Mesh) => {
  const c = avg3(m.verts);
  let vol = 0;
  for (const f of m.faces) {
    const p0 = sub(m.verts[f.v[0]], c);
    for (let i = 1; i + 1 < f.v.length; i++) vol += dot(p0, cross(sub(m.verts[f.v[i]], c), sub(m.verts[f.v[i + 1]], c)));
  }
  return vol / 6;
};
const bbox = (m: Mesh) => {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of m.verts) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
  return { lo, hi };
};

describe('modifiers', () => {
  it('array of cubes merges touching vertices into one closed solid', () => {
    const m = arrayMod(createPrimitive('cube'), 0, 3, 1, 0, true);
    expect(m.faces.length).toBe(14);
    expect(closed(m)).toBe(true);
    expect(consistent(m)).toBe(true);
    const { lo, hi } = bbox(m);
    expect(hi[0] - lo[0]).toBeCloseTo(6);
    expect(m.verts.length).toBe(16);
  });

  it('array without merge keeps separate copies', () => {
    const m = arrayMod(createPrimitive('cube'), 1, 4, 1.5, 0, false);
    expect(m.verts.length).toBe(32);
    expect(closed(m)).toBe(true);
  });

  it('solidify a plane gives a closed, consistent box', () => {
    const plane = createPrimitive('grid', { segments: 2 });
    const m = solidify(plane, 0.2, -1, true);
    expect(closed(m)).toBe(true);
    expect(consistent(m)).toBe(true);
    expect(volume(m)).toBeGreaterThan(0);
    const { lo, hi } = bbox(m);
    expect(hi[1] - lo[1]).toBeCloseTo(0.2);
  });

  it('solidify a closed cube makes a hollow shell', () => {
    const m = solidify(createPrimitive('cube'), 0.1, -1, true);
    expect(m.faces.length).toBe(12);
    expect(closed(m)).toBe(true);
    expect(consistent(m)).toBe(true);
  });

  it('twist keeps the mid section and rotates the ends', () => {
    const m = createPrimitive('cube');
    const before = m.verts.map((p) => [...p]);
    deform(m, 'twist', 1, 90);
    // radius about the Y axis is preserved
    m.verts.forEach((p, i) => expect(Math.hypot(p[0], p[2])).toBeCloseTo(Math.hypot(before[i][0], before[i][2])));
    expect(m.verts.some((p, i) => Math.abs(p[0] - before[i][0]) > 0.1)).toBe(true);
  });

  it('taper shrinks one end and bend curves the axis', () => {
    const m = createPrimitive('cube');
    deform(m, 'taper', 1, 1);
    const top = m.verts.filter((p) => p[1] > 0), bot = m.verts.filter((p) => p[1] < 0);
    expect(Math.abs(top[0][0])).toBeGreaterThan(Math.abs(bot[0][0]));
    const g = createPrimitive('grid', { segments: 8 });
    deform(g, 'bend', 0, 90);
    expect(bbox(g).hi[1] - bbox(g).lo[1]).toBeGreaterThan(0.3);
  });

  it('stack evaluates new modifier types without touching the base mesh', () => {
    const base = createPrimitive('uvsphere');
    const v0 = base.verts.map((p) => [...p]);
    const mods = (['array', 'solidify', 'deform', 'smooth', 'wave'] as const).map((t) => newModifier(t, base));
    const out = evaluate(base, mods);
    expect(out.faces.length).toBeGreaterThan(base.faces.length);
    expect(out.verts.every((p) => p.every(Number.isFinite))).toBe(true);
    expect(base.verts.map((p) => [...p])).toEqual(v0);
  });
});

describe('edit ops', () => {
  it('spin a profile 360° makes a closed lathe', () => {
    // profile: polyline from (0,1,0) out to (1,0.5,0), (1,-0.5,0) back to (0,-1,0)
    const m = new Mesh();
    const pts: [number, number, number][] = [[0, 1, 0], [1, 0.5, 0], [1, -0.5, 0], [0, -1, 0]];
    pts.forEach((p) => m.addVert(p));
    for (let i = 0; i < 3; i++) m.looseEdges.push([i, i + 1]);
    m.changed();
    m.selectAll('vert');
    m.flush('vert');
    expect(ops.spin(m, 360, 12, 1)).toBe(true);
    expect(m.looseEdges.length).toBe(0);
    expect(closed(m)).toBe(true);
    expect(consistent(m)).toBe(true);
    expect(volume(m)).toBeGreaterThan(0);
    expect(m.verts.length).toBe(2 + 2 * 12);
    expect(m.faces.length).toBe(36);
  });

  it('partial spin leaves open ends', () => {
    const m = new Mesh();
    m.addVert([1, 0, 0]); m.addVert([1, 1, 0]);
    m.looseEdges.push([0, 1]);
    m.changed();
    m.selectAll('vert'); m.flush('vert');
    ops.spin(m, 90, 4, 1);
    expect(m.faces.length).toBe(4);
    expect(m.verts.length).toBe(10);
  });

  it('poke turns quads into triangle fans', () => {
    const m = createPrimitive('cube');
    m.selF = new Set([0]); m.flush('face');
    expect(ops.pokeFaces(m, 0.5)).toBe(1);
    expect(m.faces.length).toBe(9);
    expect(closed(m)).toBe(true);
    expect(consistent(m)).toBe(true);
  });

  it('shrink/fatten grows a sphere uniformly', () => {
    const m = createPrimitive('icosphere');
    m.selectAll('vert');
    ops.shrinkFatten(m, 0.5);
    for (const p of m.verts) expect(Math.hypot(...p)).toBeCloseTo(1.5, 2);
  });

  it('randomize is deterministic per seed', () => {
    const a = createPrimitive('cube'), b = createPrimitive('cube');
    a.selectAll('vert'); b.selectAll('vert');
    ops.randomizeVerts(a, 0.1, 7); ops.randomizeVerts(b, 0.1, 7);
    expect(a.verts).toEqual(b.verts);
    expect(a.verts).not.toEqual(createPrimitive('cube').verts);
  });
});

describe('weights through new tools', () => {
  const weighted = () => {
    const m = createPrimitive('cube');
    const g = m.groupIndex('bone', true);
    m.verts.forEach((_, v) => m.setWeight(v, g, m.verts[v][1] > 0 ? 1 : 0.5));
    return m;
  };
  it('array and solidify carry vertex weights', () => {
    const a = arrayMod(weighted(), 0, 3, 1, 0, true);
    expect(a.groups).toEqual(['bone']);
    expect(a.verts.every((_, v) => a.weightsOf(v).length === 1)).toBe(true);
    const s = solidify(weighted(), 0.1, -1, true);
    expect(s.verts.every((p, v) => Math.abs(s.weightsOf(v)[0][1] - (p[1] > 0 ? 1 : 0.5)) < 1e-9)).toBe(true);
  });
  it('poke blends the face weights into the new centre', () => {
    const m = weighted();
    m.selF = new Set([0]); m.flush('face');
    ops.pokeFaces(m);
    const c = m.verts.length - 1;
    expect(m.weightsOf(c)[0][1]).toBeCloseTo(0.75);
  });
});
