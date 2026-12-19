import { Mesh, Face, ekey } from './mesh';
import { V2, V3, avg2, avg3, lerp2, polyNormal, polyNormalRaw } from './vec';
import { remesh, RemeshMode, defaultRemeshSize } from './remesh';
import { decimate, DecimateMode } from './decimate';
import { mergeByDistance } from './ops';
import { flipName } from './armature';
import { deformMesh } from './skin';
import type { Matrix4 } from 'three';
import { boolean as csgBoolean, BoolOp } from './csg';

export type ModifierType = 'mirror' | 'subsurf' | 'remesh' | 'decimate' | 'armature' | 'array' | 'solidify' | 'deform' | 'smooth' | 'wave' | 'boolean';
export type DeformMode = 'twist' | 'bend' | 'taper' | 'stretch';

/** Modifiers too slow to re-run on every edit (deferred while dragging, hidden in edit mode). */
export const HEAVY_MODIFIERS: ModifierType[] = ['remesh', 'decimate'];

export interface Modifier {
  id: string;
  type: ModifierType;
  enabled: boolean;
  /** mirror: axis 0/1/2 ; subsurf: levels */
  axis?: 0 | 1 | 2;
  mergeDist?: number;
  levels?: number;
  // remesh
  remeshMode?: RemeshMode;
  size?: number;
  smooth?: number;
  project?: boolean;
  iterations?: number;
  quads?: boolean;
  // decimate
  decimateMode?: DecimateMode;
  ratio?: number;
  angle?: number;
  delimitSeams?: boolean;
  keepBoundary?: boolean;
  // array
  count?: number;
  /** array: offset relative to the mesh size along axis (1 = touching). */
  relOffset?: number;
  /** array: extra constant offset in world units. */
  constOffset?: number;
  merge?: boolean;
  // solidify
  thickness?: number;
  /** solidify: -1 inside … 1 outside */
  offset?: number;
  rim?: boolean;
  // deform / smooth / wave
  deformMode?: DeformMode;
  /** twist/bend: degrees; taper/stretch: factor; smooth: strength; wave: height */
  amount?: number;
  /** wave: wavelength */
  width?: number;
  /** armature: id of the armature object that deforms this mesh; boolean: id of the operand object */
  target?: string;
  /** boolean: operation with the target object */
  boolOp?: BoolOp;
}

/** Scene access the armature modifier needs: mesh-space skin matrices of an armature object. */
export interface EvalContext {
  skin(targetId: string): Map<string, Matrix4> | null;
  /** Boolean operand: another object's evaluated mesh and the matrix into this object's space. */
  operand?(targetId: string): { mesh: Mesh; matrix: Matrix4 } | null;
}

export function newModifier(type: ModifierType, mesh?: Mesh): Modifier {
  const id = Math.random().toString(36).slice(2, 9);
  switch (type) {
    case 'mirror': return { id, type, enabled: true, axis: 0, mergeDist: 0.001 };
    case 'subsurf': return { id, type, enabled: true, levels: 1 };
    case 'remesh': return { id, type, enabled: true, remeshMode: 'voxel', size: mesh ? defaultRemeshSize(mesh, 1 / 40) : 0.05, smooth: 1, project: true, iterations: 4, quads: false };
    case 'decimate': return { id, type, enabled: true, decimateMode: 'collapse', ratio: 0.5, quads: true, keepBoundary: true, iterations: 1, angle: 5, delimitSeams: false };
    case 'array': return { id, type, enabled: true, axis: 0, count: 3, relOffset: 1, constOffset: 0, merge: true };
    case 'solidify': return { id, type, enabled: true, thickness: mesh ? Math.max(1e-3, meshSize(mesh) * 0.05) : 0.05, offset: -1, rim: true };
    case 'deform': return { id, type, enabled: true, deformMode: 'twist', axis: 1, amount: 45 };
    case 'smooth': return { id, type, enabled: true, amount: 0.5, iterations: 4 };
    case 'wave': return { id, type, enabled: true, axis: 0, amount: 0.1, width: 1 };
    case 'armature': return { id, type, enabled: true, target: '' };
    case 'boolean': return { id, type, enabled: true, target: '', boolOp: 'difference' };
  }
}

/** Evaluate the modifier stack and return a new mesh (no selection data). */
export function evaluate(base: Mesh, mods: Modifier[], ctx?: EvalContext): Mesh {
  let m = base;
  let copied = false;
  for (const mod of mods) {
    if (!mod.enabled) continue;
    if (!copied) { m = stripSelection(base); copied = true; }
    if (mod.type === 'armature') {
      const skin = mod.target && ctx ? ctx.skin(mod.target) : null;
      if (skin) m = deformMesh(m, skin);
      continue;
    }
    if (mod.type === 'boolean') {
      const o = mod.target && ctx?.operand ? ctx.operand(mod.target) : null;
      if (o && o.mesh.faces.length) m = csgBoolean(m, o.mesh, mod.boolOp ?? 'difference', { matrix: o.matrix });
      continue;
    }
    if (mod.type === 'mirror') m = mirror(m, mod.axis ?? 0, mod.mergeDist ?? 0.001);
    else if (mod.type === 'subsurf') for (let i = 0; i < Math.min(4, mod.levels ?? 1); i++) m = catmullClark(m);
    else if (mod.type === 'remesh') m = remesh(m, { mode: mod.remeshMode ?? 'voxel', size: mod.size ?? 0.05, smooth: mod.smooth, project: mod.project, iterations: mod.iterations, quads: mod.quads });
    else if (mod.type === 'decimate') m = decimate(m, { mode: mod.decimateMode ?? 'collapse', ratio: mod.ratio, quads: mod.quads, keepBoundary: mod.keepBoundary, iterations: mod.iterations, angle: mod.angle, delimitSeams: mod.delimitSeams });
    else if (mod.type === 'array') m = arrayMod(m, mod.axis ?? 0, mod.count ?? 2, mod.relOffset ?? 1, mod.constOffset ?? 0, mod.merge ?? true);
    else if (mod.type === 'solidify') m = solidify(m, mod.thickness ?? 0.05, mod.offset ?? -1, mod.rim ?? true);
    else if (mod.type === 'deform') deform(m, mod.deformMode ?? 'twist', mod.axis ?? 1, mod.amount ?? 0);
    else if (mod.type === 'smooth') laplacianSmooth(m, mod.amount ?? 0.5, mod.iterations ?? 4);
    else if (mod.type === 'wave') wave(m, mod.axis ?? 0, mod.amount ?? 0.1, mod.width ?? 1);
  }
  return m;
}

function stripSelection(src: Mesh): Mesh {
  const m = new Mesh();
  m.verts = src.verts.map((p) => [p[0], p[1], p[2]] as V3);
  m.faces = src.faces.map((f) => ({ v: f.v.slice(), uv: f.uv.map((u) => [u[0], u[1]] as V2) }));
  m.looseEdges = src.looseEdges.map((e) => [e[0], e[1]] as [number, number]);
  m.seams = new Set(src.seams);
  m.copyWeightsFrom(src);
  m.changed();
  return m;
}

export function mirror(src: Mesh, axis: 0 | 1 | 2, mergeDist: number): Mesh {
  const m = new Mesh();
  m.verts = src.verts.map((p) => [p[0], p[1], p[2]] as V3);
  const n = src.verts.length;
  const map = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const p = src.verts[i];
    if (Math.abs(p[axis]) <= mergeDist) { map[i] = i; m.verts[i][axis] = 0; continue; }
    const q: V3 = [p[0], p[1], p[2]];
    q[axis] = -q[axis];
    map[i] = m.verts.length;
    m.verts.push(q);
  }
  if (src.groups.length) {
    m.copyWeightsFrom(src);
    // mirrored copies take the opposite side's groups (Arm.L → Arm.R)
    const flip = src.groups.map((g) => m.groupIndex(flipName(g), true));
    for (let i = 0; i < n; i++) if (map[i] !== i) m.vw[map[i]] = src.weightsOf(i).map(([g, w]) => [flip[g], w]);
  }
  m.faces = src.faces.map((f) => ({ v: f.v.slice(), uv: f.uv.map((u) => [u[0], u[1]] as V2) }));
  for (const f of src.faces) {
    const v = f.v.map((x) => map[x]).reverse();
    const uv = f.uv.map((u) => [u[0], u[1]] as V2).reverse();
    m.faces.push({ v, uv });
  }
  m.looseEdges = src.looseEdges.map((e) => [e[0], e[1]] as [number, number]);
  for (const [a, b] of src.looseEdges) m.looseEdges.push([map[a], map[b]]);
  m.seams = new Set(src.seams);
  for (const k of src.seams) { const [a, b] = k.split('_').map(Number); m.seams.add(ekey(map[a], map[b])); }
  m.changed();
  m.cleanup();
  return m;
}

/** One level of Catmull–Clark subdivision on an n-gon mesh (with boundary rules). */
export function catmullClark(src: Mesh): Mesh {
  const V = src.verts;
  const edges = src.edges;
  const facePts: V3[] = src.faces.map((f) => avg3(f.v.map((i) => V[i])));
  const edgePts: V3[] = edges.map((e) => {
    if (e.faces.length === 2) return avg3([V[e.a], V[e.b], facePts[e.faces[0]], facePts[e.faces[1]]]);
    return avg3([V[e.a], V[e.b]]);
  });
  const isBoundaryV = new Uint8Array(V.length);
  for (const e of edges) if (e.faces.length !== 2) { isBoundaryV[e.a] = 1; isBoundaryV[e.b] = 1; }
  const newV: V3[] = V.map((p, i) => {
    const vf = src.vertFaces(i);
    const ve = src.vertEdges(i);
    if (!vf.length) return [p[0], p[1], p[2]];
    if (isBoundaryV[i]) {
      const be = ve.filter((e) => e.faces.length !== 2);
      if (be.length !== 2) return [p[0], p[1], p[2]]; // corner / non-manifold: keep
      const a = be[0].a === i ? V[be[0].b] : V[be[0].a];
      const b = be[1].a === i ? V[be[1].b] : V[be[1].a];
      return [p[0] * 0.75 + (a[0] + b[0]) * 0.125, p[1] * 0.75 + (a[1] + b[1]) * 0.125, p[2] * 0.75 + (a[2] + b[2]) * 0.125];
    }
    const n = vf.length;
    const F = avg3(vf.map((f) => facePts[f]));
    const R = avg3(ve.map((e) => avg3([V[e.a], V[e.b]])));
    return [
      (F[0] + 2 * R[0] + (n - 3) * p[0]) / n,
      (F[1] + 2 * R[1] + (n - 3) * p[1]) / n,
      (F[2] + 2 * R[2] + (n - 3) * p[2]) / n,
    ];
  });
  const out = new Mesh();
  out.verts = newV;
  const fBase = out.verts.length;
  out.verts.push(...facePts);
  const eBase = out.verts.length;
  out.verts.push(...edgePts);
  if (src.groups.length) {
    // weights follow the simple averages (vertex keeps its own, face/edge points blend their corners)
    out.groups = src.groups.slice();
    out.vw = V.map((_, i) => src.weightsOf(i).map(([g, w]) => [g, w] as [number, number]));
    for (const f of src.faces) out.vw.push(src.blendWeights(f.v.map((v) => [v, 1 / f.v.length])));
    for (const e of edges) out.vw.push(src.blendWeights([[e.a, 0.5], [e.b, 0.5]]));
  }
  const eIndex = (a: number, b: number) => eBase + src.edgeIndex(ekey(a, b))!;
  const faces: Face[] = [];
  src.faces.forEach((f, fi) => {
    const n = f.v.length;
    const cuv = avg2(f.uv);
    for (let i = 0; i < n; i++) {
      const prev = (i + n - 1) % n, next = (i + 1) % n;
      faces.push({
        v: [f.v[i], eIndex(f.v[i], f.v[next]), fBase + fi, eIndex(f.v[prev], f.v[i])],
        uv: [f.uv[i], lerp2(f.uv[i], f.uv[next], 0.5), cuv, lerp2(f.uv[prev], f.uv[i], 0.5)],
      });
    }
  });
  out.faces = faces;
  // loose edges: split in two
  for (const [a, b] of src.looseEdges) { const m = eIndex(a, b); out.looseEdges.push([a, m], [m, b]); }
  for (const k of src.seams) {
    const e = src.edge(k);
    if (!e) continue;
    const m = eIndex(e.a, e.b);
    out.seams.add(ekey(e.a, m)); out.seams.add(ekey(m, e.b));
  }
  out.changed();
  return out;
}

// ---------------------------------------------------------------- shape modifiers

function bounds(m: Mesh): { min: V3; max: V3 } {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of m.verts) for (let k = 0; k < 3; k++) { if (p[k] < min[k]) min[k] = p[k]; if (p[k] > max[k]) max[k] = p[k]; }
  if (!m.verts.length) return { min: [0, 0, 0], max: [0, 0, 0] };
  return { min, max };
}

function meshSize(m: Mesh): number {
  const { min, max } = bounds(m);
  return Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1e-3);
}

/** Repeat the mesh `count` times along an axis. */
export function arrayMod(src: Mesh, axis: 0 | 1 | 2, count: number, rel: number, cst: number, merge: boolean): Mesh {
  count = Math.max(1, Math.min(64, Math.round(count)));
  if (count === 1) return src;
  const { min, max } = bounds(src);
  const step = (max[axis] - min[axis]) * rel + cst;
  const m = new Mesh();
  const n = src.verts.length;
  // faces that end up coincident with a face of the next copy are internal walls: drop both
  const drop = new Set<string>();
  if (merge) {
    const eps = Math.max(1e-5, meshSize(src) * 1e-4);
    const fkey = (f: Face, shift: number) => f.v.map((i) => { const p = src.verts[i]; return [p[0], p[1], p[2]].map((x, k) => Math.round((x + (k === axis ? shift : 0)) / eps)).join(','); }).sort().join('|');
    const keys = new Map<string, number>();
    src.faces.forEach((f, fi) => keys.set(fkey(f, 0), fi));
    src.faces.forEach((f, fi) => {
      const o = keys.get(fkey(f, step));
      if (o !== undefined && o !== fi) { drop.add(`${fi}-`); drop.add(`${o}+`); }
    });
  }
  if (src.groups.length) m.groups = src.groups.slice();
  for (let c = 0; c < count; c++) {
    const base = c * n;
    if (src.groups.length) for (let i = 0; i < n; i++) m.vw[base + i] = src.weightsOf(i).map(([g, w]) => [g, w] as [number, number]);
    for (const p of src.verts) { const q: V3 = [p[0], p[1], p[2]]; q[axis] += step * c; m.verts.push(q); }
    src.faces.forEach((f, fi) => {
      // `fi+`: face meets the next copy, `fi-`: face meets the previous copy
      if (c < count - 1 && drop.has(`${fi}+`)) return;
      if (c > 0 && drop.has(`${fi}-`)) return;
      m.faces.push({ v: f.v.map((x) => x + base), uv: f.uv.map((u) => [u[0], u[1]] as V2) });
    });
    for (const [a, b] of src.looseEdges) m.looseEdges.push([a + base, b + base]);
    for (const k of src.seams) { const [a, b] = k.split('_').map(Number); m.seams.add(ekey(a + base, b + base)); }
  }
  m.changed();
  if (merge) mergeByDistance(m, Math.max(1e-5, meshSize(src) * 1e-4), false);
  m.clearSelection();
  return m;
}

/** Area-weighted vertex normals for every vertex. */
function vertexNormals(m: Mesh): V3[] {
  const N: V3[] = m.verts.map(() => [0, 0, 0]);
  for (const f of m.faces) {
    const n = polyNormalRaw(f.v.map((i) => m.verts[i]));
    for (const v of f.v) { N[v][0] += n[0]; N[v][1] += n[1]; N[v][2] += n[2]; }
  }
  return N.map((n) => { const l = Math.hypot(n[0], n[1], n[2]); return l > 1e-12 ? [n[0] / l, n[1] / l, n[2] / l] as V3 : [0, 0, 0] as V3; });
}

/** Give surfaces a thickness: offset shell + reversed inner shell + rim on open edges. */
export function solidify(src: Mesh, thickness: number, offset: number, rim: boolean): Mesh {
  const N = vertexNormals(src);
  // even thickness: scale by 1/cos between vertex normal and adjacent face normals (clamped)
  const scaleK = src.verts.map(() => 1);
  const fN = src.faces.map((f) => polyNormal(f.v.map((i) => src.verts[i])));
  src.faces.forEach((f, fi) => {
    for (const v of f.v) {
      const c = Math.abs(N[v][0] * fN[fi][0] + N[v][1] * fN[fi][1] + N[v][2] * fN[fi][2]);
      scaleK[v] = Math.max(scaleK[v], Math.min(2, 1 / Math.max(c, 0.5)));
    }
  });
  const outer = (offset + 1) / 2, inner = outer - 1; // fraction along normal for each shell
  const m = new Mesh();
  const n = src.verts.length;
  const at = (v: number, t: number): V3 => { const p = src.verts[v], k = thickness * t * scaleK[v]; return [p[0] + N[v][0] * k, p[1] + N[v][1] * k, p[2] + N[v][2] * k]; };
  for (let v = 0; v < n; v++) m.verts.push(at(v, outer));
  for (let v = 0; v < n; v++) m.verts.push(at(v, inner));
  if (src.groups.length) {
    m.groups = src.groups.slice();
    for (let v = 0; v < n; v++) { const l = src.weightsOf(v); m.vw[v] = l.map(([g, w]) => [g, w]); m.vw[v + n] = l.map(([g, w]) => [g, w]); }
  }
  for (const f of src.faces) {
    m.faces.push({ v: f.v.slice(), uv: f.uv.map((u) => [u[0], u[1]] as V2) });
    m.faces.push({ v: f.v.map((x) => x + n).reverse(), uv: f.uv.map((u) => [u[0], u[1]] as V2).reverse() });
  }
  if (rim) {
    for (const f of src.faces) {
      const k = f.v.length;
      for (let i = 0; i < k; i++) {
        const a = f.v[i], b = f.v[(i + 1) % k];
        const e = src.edge(ekey(a, b));
        if (!e || e.faces.length !== 1) continue;
        const ua = f.uv[i], ub = f.uv[(i + 1) % k];
        m.faces.push({ v: [b, a, a + n, b + n], uv: [[ub[0], ub[1]], [ua[0], ua[1]], [ua[0], ua[1]], [ub[0], ub[1]]] });
      }
    }
  }
  for (const k of src.seams) { const [a, b] = k.split('_').map(Number); m.seams.add(ekey(a, b)); m.seams.add(ekey(a + n, b + n)); }
  m.changed();
  return m;
}

/** Twist / bend / taper / stretch along an axis, measured over the mesh bounds. In place. */
export function deform(m: Mesh, mode: DeformMode, axis: 0 | 1 | 2, amount: number) {
  if (!m.verts.length || !amount) return;
  const { min, max } = bounds(m);
  const len = Math.max(max[axis] - min[axis], 1e-6);
  const a1 = ((axis + 1) % 3) as 0 | 1 | 2, a2 = ((axis + 2) % 3) as 0 | 1 | 2;
  const mid = (min[axis] + max[axis]) / 2;
  const c1 = (min[a1] + max[a1]) / 2, c2 = (min[a2] + max[a2]) / 2;
  for (const p of m.verts) {
    const t = (p[axis] - min[axis]) / len; // 0..1
    if (mode === 'twist') {
      const ang = (amount * Math.PI / 180) * (t - 0.5);
      const x = p[a1] - c1, y = p[a2] - c2, c = Math.cos(ang), s = Math.sin(ang);
      p[a1] = c1 + x * c - y * s; p[a2] = c2 + x * s + y * c;
    } else if (mode === 'taper') {
      const k = Math.max(0, 1 + amount * (t - 0.5));
      p[a1] = c1 + (p[a1] - c1) * k; p[a2] = c2 + (p[a2] - c2) * k;
    } else if (mode === 'stretch') {
      const k = 1 + amount;
      const side = 1 / Math.sqrt(Math.max(k, 0.05));
      p[axis] = mid + (p[axis] - mid) * k;
      p[a1] = c1 + (p[a1] - c1) * side; p[a2] = c2 + (p[a2] - c2) * side;
    } else {
      // bend around a1 axis: the segment along `axis` becomes an arc of `amount` degrees
      const theta = amount * Math.PI / 180;
      if (Math.abs(theta) < 1e-6) continue;
      const R = len / theta;
      const ang = (p[axis] - mid) / len * theta;
      // bend towards Y for X/Z, towards Z for Y
      const bd = axis === 1 ? 2 : 1, cb = (min[bd] + max[bd]) / 2;
      const d = p[bd] - cb; // distance from the neutral plane toward the bend centre
      const r = R - d;
      p[axis] = mid + Math.sin(ang) * r;
      p[bd] = cb + R - Math.cos(ang) * r;
    }
  }
  m.changed();
}

/** Laplacian smoothing; boundary vertices only move along the boundary. In place. */
export function laplacianSmooth(m: Mesh, factor: number, iterations: number) {
  const n = m.verts.length;
  const nb: number[][] = Array.from({ length: n }, () => []);
  const bnb: number[][] = Array.from({ length: n }, () => []);
  for (const e of m.edges) {
    nb[e.a].push(e.b); nb[e.b].push(e.a);
    if (e.faces.length < 2) { bnb[e.a].push(e.b); bnb[e.b].push(e.a); }
  }
  iterations = Math.max(1, Math.min(50, Math.round(iterations)));
  for (let it = 0; it < iterations; it++) {
    const next = m.verts.map((p) => [p[0], p[1], p[2]] as V3);
    for (let v = 0; v < n; v++) {
      const list = bnb[v].length ? (bnb[v].length === 2 ? bnb[v] : null) : nb[v];
      if (!list || !list.length) continue;
      const c = avg3(list.map((i) => m.verts[i]));
      const p = m.verts[v];
      next[v] = [p[0] + (c[0] - p[0]) * factor, p[1] + (c[1] - p[1]) * factor, p[2] + (c[2] - p[2]) * factor];
    }
    m.verts = next;
  }
  m.changed();
}

/** Sine wave displacement along the vertex normals, travelling along an axis. In place. */
export function wave(m: Mesh, axis: 0 | 1 | 2, height: number, width: number) {
  const N = vertexNormals(m);
  const w = Math.max(width, 1e-4);
  m.verts.forEach((p, i) => {
    const d = Math.sin((p[axis] / w) * Math.PI * 2) * height;
    p[0] += N[i][0] * d; p[1] += N[i][1] * d; p[2] += N[i][2] * d;
  });
  m.changed();
}
