import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { createPrimitive } from '../src/core/primitives';
import { boolean, slice, meshVolume, meshArea, nonManifoldEdges } from '../src/core/csg';
import { Mesh } from '../src/core/mesh';

const cube = (s = 2) => createPrimitive('cube', { size: s });
const moved = (x: number, y = 0, z = 0) => new THREE.Matrix4().makeTranslation(x, y, z);

describe('csg booleans', () => {
  it('union of overlapping cubes is closed with the right volume', () => {
    const r = boolean(cube(), cube(), 'union', { matrix: moved(1, 1, 1) });
    expect(nonManifoldEdges(r)).toBe(0);
    expect(meshVolume(r)).toBeCloseTo(8 + 8 - 1, 4);
  });

  it('difference cuts a notch', () => {
    const r = boolean(cube(), cube(), 'difference', { matrix: moved(1, 1, 1) });
    expect(nonManifoldEdges(r)).toBe(0);
    expect(meshVolume(r)).toBeCloseTo(7, 4);
    // tidy output: big faces are merged back into n-gons, not a triangle soup
    expect(r.faces.length).toBeLessThanOrEqual(12);
  });

  it('intersect keeps the overlap', () => {
    const r = boolean(cube(), cube(), 'intersect', { matrix: moved(1, 1, 1) });
    expect(nonManifoldEdges(r)).toBe(0);
    expect(meshVolume(r)).toBeCloseTo(1, 4);
    expect(r.faces.length).toBe(6);
    expect(r.verts.length).toBe(8);
  });

  it('drilling a hole through a cube stays watertight', () => {
    const cyl = createPrimitive('cylinder', { size: 0.5, segments: 16 });
    const tall = new THREE.Matrix4().makeScale(1, 3, 1);
    const r = boolean(cube(), cyl, 'difference', { matrix: tall });
    expect(nonManifoldEdges(r)).toBe(0);
    const vc = meshVolume(boolean(cube(), cyl, 'intersect', { matrix: tall }));
    expect(meshVolume(r) + vc).toBeCloseTo(8, 3);
    expect(vc).toBeGreaterThan(1.2); // ~ pi * 0.5^2 * 2 (polygonal)
  });

  it('subtracting something outside changes nothing', () => {
    const r = boolean(cube(), cube(), 'difference', { matrix: moved(5, 0, 0) });
    expect(meshVolume(r)).toBeCloseTo(8, 5);
    expect(r.faces.length).toBe(6);
  });

  it('cubes sharing a face fuse into one box', () => {
    const r = boolean(cube(), cube(), 'union', { matrix: moved(2, 0, 0) });
    expect(nonManifoldEdges(r)).toBe(0);
    expect(meshVolume(r)).toBeCloseTo(16, 4);
    expect(r.faces.length).toBe(6);
  });

  it('mirrored operands keep outward normals', () => {
    const r = boolean(cube(), cube(), 'union', { matrix: new THREE.Matrix4().makeScale(-1, 1, 1).setPosition(1, 0, 0) });
    expect(meshVolume(r)).toBeCloseTo(12, 4);
  });

  it('spheres: union/difference/intersect volumes add up', () => {
    const s = createPrimitive('uvsphere', { size: 1, segments: 16, rings: 10 });
    const M = moved(0.8, 0.3, 0);
    const va = meshVolume(s);
    const u = boolean(s, s, 'union', { matrix: M });
    const d = boolean(s, s, 'difference', { matrix: M });
    const i = boolean(s, s, 'intersect', { matrix: M });
    for (const r of [u, d, i]) expect(nonManifoldEdges(r)).toBe(0);
    expect(meshVolume(d) + meshVolume(i)).toBeCloseTo(va, 3);
    expect(meshVolume(u)).toBeCloseTo(2 * va - meshVolume(i), 3);
  });

  it('carries vertex weights across operands', () => {
    const a = cube();
    a.groups = ['A'];
    a.vw = a.verts.map(() => [[0, 1]]);
    const b = cube();
    b.groups = ['B'];
    b.vw = b.verts.map(() => [[0, 1]]);
    const r = boolean(a, b, 'union', { matrix: moved(1, 1, 1) });
    expect(r.groups).toEqual(['A', 'B']);
    const far = r.verts.findIndex((p) => p[0] > 1.5);
    expect(r.weightsOf(far)).toEqual([[1, 1]]);
  });
});

describe('slice', () => {
  it('cuts a cube in two capped halves', () => {
    const { above, below } = slice(cube(), [0, 1, 0], 0.5, true);
    expect(nonManifoldEdges(above)).toBe(0);
    expect(nonManifoldEdges(below)).toBe(0);
    expect(meshVolume(above)).toBeCloseTo(2, 4);
    expect(meshVolume(below)).toBeCloseTo(6, 4);
    expect(above.faces.length).toBe(6);
  });

  it('without fill leaves open halves', () => {
    const { above } = slice(cube(), [1, 0, 0], 0, false);
    expect(above.faces.length).toBe(5);
    expect(meshArea(above)).toBeCloseTo(4 + 4 * 2, 4);
  });

  it('caps a tube with a hole', () => {
    const t: Mesh = createPrimitive('tube', { size: 1, segments: 16 });
    const { above } = slice(t, [0, 1, 0], 0, true);
    expect(nonManifoldEdges(above)).toBe(0);
    expect(meshVolume(above)).toBeGreaterThan(0);
  });
});

import { Scene, SceneObject, evalContext, dependencyKey } from '../src/core/scene';
import { evaluate, newModifier } from '../src/core/modifiers';

describe('boolean modifier', () => {
  it('cuts with another object live and tracks its transform', () => {
    const scene = new Scene();
    const base = scene.add(new SceneObject('Base', cube()));
    const cutter = scene.add(new SceneObject('Cutter', cube()), false);
    cutter.position = [1, 1, 1];
    base.modifiers.push({ ...newModifier('boolean'), target: cutter.id, boolOp: 'difference' });
    const k1 = dependencyKey(scene, base);
    expect(meshVolume(evaluate(base.mesh, base.modifiers, evalContext(scene, base)))).toBeCloseTo(7, 4);
    cutter.position = [5, 0, 0];
    expect(dependencyKey(scene, base)).not.toBe(k1);
    expect(meshVolume(evaluate(base.mesh, base.modifiers, evalContext(scene, base)))).toBeCloseTo(8, 4);
    // the base's own transform is accounted for: base scaled ×2 spans −2…2 in the world and the
    // cutter (0…2) sits wholly in its corner: 8 world units³ = 1 local unit³ removed
    cutter.position = [1, 1, 1];
    base.scale = [2, 2, 2];
    expect(meshVolume(evaluate(base.mesh, base.modifiers, evalContext(scene, base)))).toBeCloseTo(7, 4);
    cutter.position = [2, 2, 2]; // now only a 1×1×1 world corner overlaps = 1/8 local
    expect(meshVolume(evaluate(base.mesh, base.modifiers, evalContext(scene, base)))).toBeCloseTo(8 - 1 / 8, 4);
  });

  it('survives a cycle between two objects', () => {
    const scene = new Scene();
    const a = scene.add(new SceneObject('A', cube()));
    const b = scene.add(new SceneObject('B', cube()), false);
    b.position = [1, 0, 0];
    a.modifiers.push({ ...newModifier('boolean'), target: b.id });
    b.modifiers.push({ ...newModifier('boolean'), target: a.id });
    expect(() => evaluate(a.mesh, a.modifiers, evalContext(scene, a))).not.toThrow();
    expect(dependencyKey(scene, a).length).toBeGreaterThan(0);
  });

  it('round-trips wire display through JSON', () => {
    const o = new SceneObject('C', cube());
    o.display = 'wire';
    expect(SceneObject.fromJSON(o.toJSON()).display).toBe('wire');
  });
});
