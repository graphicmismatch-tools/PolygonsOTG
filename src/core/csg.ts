/**
 * Constructive solid geometry (booleans) on polygon meshes.
 *
 * Each operand's faces go into a bounding volume hierarchy. Every polygon of
 * one operand is split only by the planes of the other operand's faces that
 * actually cross it, so the cost follows the size of the intersection rather
 * than the size of the meshes (a phone can cut a hole in a dense mesh). Each
 * fragment is then classified as inside / outside / on the other surface
 * (coplanar faces are cut along each other's outlines) with ray parity
 * tests, and kept or dropped according to the operation. The polygon soup is then turned back into a clean mesh: vertices are
 * welded, T-junctions left by the splits are stitched, the fragments of each
 * original face are merged back into n-gons and collinear vertices dissolved,
 * so cutting a cube with a cube gives a tidy, watertight result with quads
 * and n-gons instead of a triangle shower.
 *
 * Per-corner UVs and vertex weights are interpolated across every split.
 */
import { Mesh, Face, VW } from './mesh';
import { V2, V3, cross, dot, sub, polyNormalRaw } from './vec';
import { triangulateFace } from './ops';
import type { Matrix4 } from 'three';

export type BoolOp = 'union' | 'difference' | 'intersect';

export const BOOL_LABEL: Record<BoolOp, string> = { union: 'Union', difference: 'Difference', intersect: 'Intersect' };

interface CV { p: V3; uv: V2; w: VW | null }
interface Poly { v: CV[]; n: V3; d: number; src: number }
interface Plane { n: V3; d: number }
interface Box { min: V3; max: V3 }

const COPLANAR = 0, FRONT = 1, BACK = 2, SPANNING = 3;

function lerpCV(a: CV, b: CV, t: number): CV {
  let w: VW | null = null;
  if (a.w || b.w) {
    const acc = new Map<number, number>();
    for (const [g, x] of a.w ?? []) acc.set(g, (acc.get(g) ?? 0) + x * (1 - t));
    for (const [g, x] of b.w ?? []) acc.set(g, (acc.get(g) ?? 0) + x * t);
    w = [...acc].filter(([, x]) => x > 1e-4);
  }
  return {
    p: [a.p[0] + (b.p[0] - a.p[0]) * t, a.p[1] + (b.p[1] - a.p[1]) * t, a.p[2] + (b.p[2] - a.p[2]) * t],
    uv: [a.uv[0] + (b.uv[0] - a.uv[0]) * t, a.uv[1] + (b.uv[1] - a.uv[1]) * t],
    w,
  };
}

const flipPoly = (p: Poly): Poly => ({ v: p.v.slice().reverse(), n: [-p.n[0], -p.n[1], -p.n[2]], d: -p.d, src: p.src });

/** Split `poly` by `pl`, appending pieces to the four lists (csg.js semantics). */
function split(pl: Plane, poly: Poly, eps: number, cf: Poly[], cb: Poly[], f: Poly[], b: Poly[]) {
  let type = 0;
  const types: number[] = [];
  for (const v of poly.v) {
    const t = dot(pl.n, v.p) - pl.d;
    const ty = t < -eps ? BACK : t > eps ? FRONT : COPLANAR;
    type |= ty;
    types.push(ty);
  }
  switch (type) {
    case COPLANAR: (dot(pl.n, poly.n) > 0 ? cf : cb).push(poly); break;
    case FRONT: f.push(poly); break;
    case BACK: b.push(poly); break;
    default: {
      const fv: CV[] = [], bv: CV[] = [];
      const n = poly.v.length;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        const ti = types[i], tj = types[j];
        const vi = poly.v[i], vj = poly.v[j];
        if (ti !== BACK) fv.push(vi);
        if (ti !== FRONT) bv.push(vi);
        if ((ti | tj) === SPANNING) {
          const t = (pl.d - dot(pl.n, vi.p)) / dot(pl.n, sub(vj.p, vi.p));
          const v = lerpCV(vi, vj, t);
          fv.push(v); bv.push(v);
        }
      }
      if (fv.length >= 3) f.push({ v: fv, n: poly.n, d: poly.d, src: poly.src });
      if (bv.length >= 3) b.push({ v: bv, n: poly.n, d: poly.d, src: poly.src });
    }
  }
}

function polyBox(p: Poly): Box {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const v of p.v) for (let k = 0; k < 3; k++) { if (v.p[k] < min[k]) min[k] = v.p[k]; if (v.p[k] > max[k]) max[k] = v.p[k]; }
  return { min, max };
}
const overlaps = (a: Box, b: Box, e: number) => a.min[0] <= b.max[0] + e && a.max[0] >= b.min[0] - e && a.min[1] <= b.max[1] + e && a.max[1] >= b.min[1] - e && a.min[2] <= b.max[2] + e && a.max[2] >= b.min[2] - e;

interface BNode { box: Box; l: BNode | null; r: BNode | null; items: number[] | null }

/** Fixed, "irrational" ray directions for inside tests (avoid axis-aligned grazing). */
const RAYS: V3[] = [[0.5773, 0.6141, 0.5381], [-0.3170, 0.8452, -0.4302], [0.7316, -0.2205, -0.6450], [-0.6634, -0.5170, 0.5407], [0.1171, -0.9603, 0.2532]]
  .map((d) => { const l = Math.hypot(d[0], d[1], d[2]); return [d[0] / l, d[1] / l, d[2] / l] as V3; });

type Cls = 'in' | 'out' | 'same' | 'opp';

/** One boolean operand: its polygons with a bounding volume hierarchy for overlap queries and ray casts. */
class Solid {
  boxes: Box[];
  root: BNode | null;
  box: Box;
  constructor(public polys: Poly[], private eps: number) {
    this.boxes = polys.map(polyBox);
    this.box = boxOf(polys);
    this.root = polys.length ? this.build(polys.map((_, i) => i)) : null;
  }
  private build(items: number[]): BNode {
    const box: Box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
    for (const i of items) { const b = this.boxes[i]; for (let k = 0; k < 3; k++) { box.min[k] = Math.min(box.min[k], b.min[k]); box.max[k] = Math.max(box.max[k], b.max[k]); } }
    if (items.length <= 6) return { box, l: null, r: null, items };
    const ext = [0, 1, 2].map((k) => box.max[k] - box.min[k]);
    const ax = ext.indexOf(Math.max(...ext));
    const c = (i: number) => this.boxes[i].min[ax] + this.boxes[i].max[ax];
    items.sort((x, y) => c(x) - c(y));
    const h = items.length >> 1;
    return { box, l: this.build(items.slice(0, h)), r: this.build(items.slice(h)), items: null };
  }
  /** Indices of polygons whose bounds overlap `b`. */
  query(b: Box): number[] {
    const out: number[] = [];
    if (!this.root) return out;
    const e = this.eps * 4;
    const stack = [this.root];
    while (stack.length) {
      const n = stack.pop()!;
      if (!overlaps(n.box, b, e)) continue;
      if (n.items) { for (const i of n.items) if (overlaps(this.boxes[i], b, e)) out.push(i); }
      else { stack.push(n.l!, n.r!); }
    }
    return out;
  }
  /** Ray parity test; null when the ray grazes an edge (try another direction). */
  private parity(o: V3, d: V3): boolean | null {
    if (!this.root) return false;
    let hits = 0;
    const inv: V3 = [1 / d[0], 1 / d[1], 1 / d[2]];
    const stack = [this.root];
    const e = this.eps;
    while (stack.length) {
      const n = stack.pop()!;
      // slab test
      let t0 = 0, t1 = Infinity;
      for (let k = 0; k < 3; k++) {
        let a = (n.box.min[k] - e - o[k]) * inv[k], b = (n.box.max[k] + e - o[k]) * inv[k];
        if (a > b) { const t = a; a = b; b = t; }
        t0 = Math.max(t0, a); t1 = Math.min(t1, b);
      }
      if (t0 > t1) continue;
      if (!n.items) { stack.push(n.l!, n.r!); continue; }
      for (const i of n.items) {
        const p = this.polys[i];
        const den = dot(p.n, d);
        if (Math.abs(den) < 1e-9) continue;
        const t = (p.d - dot(p.n, o)) / den;
        if (t < -e) continue;
        if (t <= e) return null; // origin on this face's plane: ambiguous
        const x: V3 = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
        const m = insideMargin(p, x);
        if (m > e) hits++;
        else if (m > -e) return null; // through an edge or vertex
      }
    }
    return (hits & 1) === 1;
  }
  inside(p: V3): boolean {
    if (p[0] < this.box.min[0] - this.eps || p[0] > this.box.max[0] + this.eps || p[1] < this.box.min[1] - this.eps || p[1] > this.box.max[1] + this.eps || p[2] < this.box.min[2] - this.eps || p[2] > this.box.max[2] + this.eps) return false;
    // two clean rays that agree settle it; otherwise a third casts the deciding vote
    let yes = 0, no = 0;
    for (const d of RAYS) {
      const r = this.parity(p, d);
      if (r === null) continue;
      if (r) yes++; else no++;
      if (yes === 2 || no === 2) break;
    }
    return yes > no;
  }

  /**
   * Split `polys` wherever they cross this solid's surface and classify each
   * fragment: inside, outside, or lying on one of its faces (same / opposite facing).
   */
  cut(polys: Poly[]): { p: Poly; c: Cls }[] {
    const out: { p: Poly; c: Cls }[] = [];
    const e = this.eps;
    for (const poly of polys) {
      const pb = polyBox(poly);
      if (!overlaps(pb, this.box, e * 4)) { out.push({ p: poly, c: 'out' }); continue; }
      const cand = this.query(pb);
      let frags = [poly];
      const coplanar: number[] = [];
      for (const qi of cand) {
        const q = this.polys[qi];
        const qb = this.boxes[qi];
        const cosA = dot(q.n, poly.n);
        if (Math.abs(cosA) > 1 - 1e-9 && Math.abs(q.d - cosA * poly.d) < e * 2) {
          // coplanar: cut along q's outline so fragments are either on q or off it
          coplanar.push(qi);
          for (let i = 0; i < q.v.length; i++) {
            const a = q.v[i].p, b = q.v[(i + 1) % q.v.length].p;
            const en = cross(sub(b, a), q.n);
            const l = Math.hypot(en[0], en[1], en[2]);
            if (l < 1e-12) continue;
            const pl: Plane = { n: [en[0] / l, en[1] / l, en[2] / l], d: 0 };
            pl.d = dot(pl.n, a);
            frags = splitAll(frags, pl, e, qb);
          }
          continue;
        }
        if (!straddles(q, poly.n, poly.d, e)) {
          // q only touches this plane: if it does so along an edge, its outline still bounds a
          // region here (a sphere's equator resting on a box top), so cut along that edge
          const on = q.v.map((v) => Math.abs(dot(poly.n, v.p) - poly.d) <= e);
          if (on.filter(Boolean).length < 2) continue;
          for (let i = 0; i < q.v.length; i++) {
            const j = (i + 1) % q.v.length;
            if (!on[i] || !on[j]) continue;
            const a = q.v[i].p;
            const en = cross(sub(q.v[j].p, a), poly.n);
            const l = Math.hypot(en[0], en[1], en[2]);
            if (l < 1e-12) continue;
            const n: V3 = [en[0] / l, en[1] / l, en[2] / l];
            frags = splitAll(frags, { n, d: dot(n, a) }, e, qb);
          }
          continue;
        }
        // no crossing unless each straddles the other's plane
        if (!straddles(poly, q.n, q.d, e)) continue;
        frags = splitAll(frags, q, e, qb);
      }
      for (const f of frags) {
        const c = centroid(f);
        let cls: Cls | null = null;
        for (const qi of coplanar) {
          const q = this.polys[qi];
          if (insideMargin(q, c) > e) { cls = dot(q.n, f.n) > 0 ? 'same' : 'opp'; break; }
        }
        out.push({ p: f, c: cls ?? (this.inside(c) ? 'in' : 'out') });
      }
    }
    return out;
  }
}

/** Signed distance of x from the outline of convex polygon p (positive inside), in p's plane. */
function insideMargin(p: Poly, x: V3): number {
  let m = Infinity;
  const n = p.v.length;
  for (let i = 0; i < n; i++) {
    const a = p.v[i].p, b = p.v[(i + 1) % n].p;
    const ab = sub(b, a);
    const l = Math.hypot(ab[0], ab[1], ab[2]);
    if (l < 1e-15) continue;
    const s = dot(cross(ab, sub(x, a)), p.n) / l;
    if (s < m) m = s;
  }
  return m;
}

function straddles(p: Poly, n: V3, d: number, e: number): boolean {
  let f = false, b = false;
  for (const v of p.v) { const t = dot(n, v.p) - d; if (t > e) f = true; else if (t < -e) b = true; }
  return f && b;
}

function splitAll(frags: Poly[], pl: Plane, e: number, near: Box): Poly[] {
  const out: Poly[] = [];
  for (const f of frags) {
    if (!overlaps(polyBox(f), near, e * 4)) { out.push(f); continue; }
    split(pl, f, e, out, out, out, out);
  }
  return out;
}

function centroid(p: Poly): V3 {
  // area-weighted centroid of a convex polygon (fan) — robust for slivers
  const a = p.v[0].p;
  let cx = 0, cy = 0, cz = 0, w = 0;
  for (let i = 1; i + 1 < p.v.length; i++) {
    const b = p.v[i].p, c = p.v[i + 1].p;
    const ar = Math.hypot(...cross(sub(b, a), sub(c, a)));
    cx += (a[0] + b[0] + c[0]) / 3 * ar; cy += (a[1] + b[1] + c[1]) / 3 * ar; cz += (a[2] + b[2] + c[2]) / 3 * ar; w += ar;
  }
  if (w < 1e-30) return [a[0], a[1], a[2]];
  return [cx / w, cy / w, cz / w];
}

// ------------------------------------------------------------------ mesh → polygons

function isConvexPlanar(pts: V3[], n: V3, eps: number): boolean {
  const d = dot(n, pts[0]);
  for (const p of pts) if (Math.abs(dot(n, p) - d) > eps) return false;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length], c = pts[(i + 2) % pts.length];
    if (dot(cross(sub(b, a), sub(c, b)), n) < -eps * eps) return false;
  }
  return true;
}

function toPolys(m: Mesh, M: Matrix4 | null, gmap: number[] | null, srcOffset: number, eps: number): Poly[] {
  const e = M?.elements;
  const P: V3[] = m.verts.map((p) => e ? [
    e[0] * p[0] + e[4] * p[1] + e[8] * p[2] + e[12],
    e[1] * p[0] + e[5] * p[1] + e[9] * p[2] + e[13],
    e[2] * p[0] + e[6] * p[1] + e[10] * p[2] + e[14],
  ] : [p[0], p[1], p[2]]);
  const flip = !!M && M.determinant() < 0;
  const W = (v: number): VW | null => {
    if (!gmap) return null;
    return m.weightsOf(v).map(([g, w]) => [gmap[g], w]);
  };
  const polys: Poly[] = [];
  const push = (fi: number, idx: number[], uvs: V2[]) => {
    let loop = idx.map((v, i) => ({ p: P[v], uv: [uvs[i][0], uvs[i][1]] as V2, w: W(v) }));
    if (flip) loop = loop.reverse();
    const raw = polyNormalRaw(loop.map((c) => c.p));
    const l = Math.hypot(raw[0], raw[1], raw[2]);
    if (l < eps * eps) return; // degenerate
    const n: V3 = [raw[0] / l, raw[1] / l, raw[2] / l];
    polys.push({ v: loop, n, d: dot(n, loop[0].p), src: srcOffset + fi });
  };
  m.faces.forEach((f, fi) => {
    const pts = f.v.map((v) => P[v]);
    const raw = polyNormalRaw(pts);
    const l = Math.hypot(raw[0], raw[1], raw[2]);
    if (l < eps * eps) return;
    const n: V3 = [raw[0] / l, raw[1] / l, raw[2] / l];
    if (f.v.length === 3 || isConvexPlanar(pts, n, eps)) { push(fi, f.v, f.uv); return; }
    for (const [a, b, c] of triangulateFace(P, f.v)) push(fi, [f.v[a], f.v[b], f.v[c]], [f.uv[a], f.uv[b], f.uv[c]]);
  });
  return polys;
}

function boxOf(polys: Poly[]): Box {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of polys) for (const v of p.v) for (let k = 0; k < 3; k++) { if (v.p[k] < min[k]) min[k] = v.p[k]; if (v.p[k] > max[k]) max[k] = v.p[k]; }
  return { min, max };
}

// ------------------------------------------------------------------ public API

export interface BoolOptions {
  /** Transform taking `b` into `a`'s space (default identity). */
  matrix?: Matrix4 | null;
  /** Merge fragments of each original face back into n-gons (default true). */
  tidy?: boolean;
}

export interface BoolInfo { ms: number; polys: number }

/** Boolean of two meshes; the result lives in `a`'s space. Both operands should be closed (watertight). */
export function boolean(a: Mesh, b: Mesh, op: BoolOp, opts: BoolOptions = {}, info?: BoolInfo): Mesh {
  const t0 = performance.now();
  const groups = a.groups.slice();
  const gi = (name: string) => { let i = groups.indexOf(name); if (i < 0) { i = groups.length; groups.push(name); } return i; };
  const useW = a.groups.length > 0 || b.groups.length > 0;
  const gA = useW ? a.groups.map((_, i) => i) : null;
  const gB = useW ? b.groups.map(gi) : null;
  // tolerance relative to the size of what we're cutting
  const sizeOf = (m: Mesh) => { let s = 0; for (const p of m.verts) s = Math.max(s, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2])); return s; };
  const eps = Math.max(1e-9, Math.max(sizeOf(a), sizeOf(b) * (opts.matrix ? Math.cbrt(Math.abs(opts.matrix.determinant())) || 1 : 1), 1e-3) * 1e-6);
  const pa = toPolys(a, null, gA, 0, eps);
  const pb = toPolys(b, opts.matrix ?? null, gB, a.faces.length, eps);
  const A = new Solid(pa, eps), B = new Solid(pb, eps);
  const ca = B.cut(pa), cb = A.cut(pb);
  const out: Poly[] = [];
  // which fragments survive (coplanar overlaps: keep exactly one copy, or none)
  if (op === 'union') {
    for (const f of ca) if (f.c === 'out' || f.c === 'same') out.push(f.p);
    for (const f of cb) if (f.c === 'out') out.push(f.p);
  } else if (op === 'difference') {
    for (const f of ca) if (f.c === 'out' || f.c === 'opp') out.push(f.p);
    for (const f of cb) if (f.c === 'in') out.push(flipPoly(f.p));
  } else {
    for (const f of ca) if (f.c === 'in' || f.c === 'same') out.push(f.p);
    for (const f of cb) if (f.c === 'in') out.push(f.p);
  }
  const m = polysToMesh(out, groups, useW, eps, opts.tidy !== false);
  if (info) { info.ms = performance.now() - t0; info.polys = out.length; }
  return m;
}

/** Fold several operands into `base` one after the other. */
export function booleanMany(base: Mesh, others: { mesh: Mesh; matrix: Matrix4 | null }[], op: BoolOp): Mesh {
  let r = base;
  for (const o of others) r = boolean(r, o.mesh, op, { matrix: o.matrix });
  return r;
}

// ------------------------------------------------------------------ polygons → clean mesh

function polysToMesh(polys: Poly[], groups: string[], useW: boolean, eps: number, tidy: boolean): Mesh {
  const m = new Mesh();
  if (useW) m.groups = groups.slice();
  // weld
  const tol = eps * 20;
  const cell = tol * 4;
  const grid = new Map<string, number[]>();
  const weld = (c: CV): number => {
    const x = Math.floor(c.p[0] / cell), y = Math.floor(c.p[1] / cell), z = Math.floor(c.p[2] / cell);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (let k = -1; k <= 1; k++) {
      const l = grid.get(`${x + i},${y + j},${z + k}`);
      if (l) for (const v of l) { const q = m.verts[v]; if (Math.abs(q[0] - c.p[0]) <= tol && Math.abs(q[1] - c.p[1]) <= tol && Math.abs(q[2] - c.p[2]) <= tol) return v; }
    }
    const v = m.verts.length;
    m.verts.push([c.p[0], c.p[1], c.p[2]]);
    if (useW) m.vw.push(c.w ? c.w.map(([g, w]) => [g, w] as [number, number]) : []);
    const key = `${x},${y},${z}`;
    (grid.get(key) ?? grid.set(key, []).get(key)!).push(v);
    return v;
  };
  const src: number[] = [];
  const nrm: V3[] = [];
  for (const p of polys) {
    const v: number[] = [], uv: V2[] = [];
    for (const c of p.v) {
      const i = weld(c);
      if (v.length && v[v.length - 1] === i) continue;
      v.push(i); uv.push(c.uv);
    }
    while (v.length > 1 && v[0] === v[v.length - 1]) { v.pop(); uv.pop(); }
    if (v.length < 3 || new Set(v).size !== v.length) continue;
    const raw = polyNormalRaw(v.map((i) => m.verts[i]));
    if (Math.hypot(raw[0], raw[1], raw[2]) < tol * tol) continue; // sliver
    m.faces.push({ v, uv });
    src.push(p.src);
    nrm.push(p.n);
  }
  fixTJunctions(m, tol);
  if (tidy) {
    mergeFragments(m, src, nrm, tol);
    dissolveCollinear(m, tol);
  }
  m.cleanup();
  m.changed();
  return m;
}

/** Insert vertices that lie on another face's edge into that edge (closes cracks left by splits). */
export function fixTJunctions(m: Mesh, tol: number) {
  for (let pass = 0; pass < 4; pass++) {
    const half = new Set<string>();
    for (const f of m.faces) for (let i = 0; i < f.v.length; i++) half.add(`${f.v[i]},${f.v[(i + 1) % f.v.length]}`);
    const open: [number, number, number, number][] = []; // face, corner, a, b
    m.faces.forEach((f, fi) => {
      for (let i = 0; i < f.v.length; i++) {
        const a = f.v[i], b = f.v[(i + 1) % f.v.length];
        if (!half.has(`${b},${a}`)) open.push([fi, i, a, b]);
      }
    });
    if (!open.length) return;
    const cand = [...new Set(open.flatMap(([, , a, b]) => [a, b]))];
    const byAxis = [0, 1, 2].map((k) => cand.slice().sort((x, y) => m.verts[x][k] - m.verts[y][k]));
    const lower = (arr: number[], k: number, x: number) => { let lo = 0, hi = arr.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (m.verts[arr[mid]][k] < x) lo = mid + 1; else hi = mid; } return lo; };
    const inserts = new Map<number, Map<number, { v: number; t: number }[]>>();
    let any = false;
    for (const [fi, ci, a, b] of open) {
      const pa = m.verts[a], pb = m.verts[b];
      const d = sub(pb, pa);
      const L2 = dot(d, d);
      if (L2 < tol * tol) continue;
      const ext = [0, 1, 2].map((k) => Math.abs(d[k]));
      const k = ext.indexOf(Math.min(...ext));
      const arr = byAxis[k];
      const lo = Math.min(pa[k], pb[k]) - tol, hi = Math.max(pa[k], pb[k]) + tol;
      const hits: { v: number; t: number }[] = [];
      for (let j = lower(arr, k, lo); j < arr.length && m.verts[arr[j]][k] <= hi; j++) {
        const c = arr[j];
        if (c === a || c === b) continue;
        const pc = m.verts[c];
        const t = dot(sub(pc, pa), d) / L2;
        if (t <= 1e-6 || t >= 1 - 1e-6) continue;
        const q = sub(pc, [pa[0] + d[0] * t, pa[1] + d[1] * t, pa[2] + d[2] * t]);
        if (dot(q, q) > tol * tol * 4) continue;
        hits.push({ v: c, t });
      }
      if (!hits.length) continue;
      hits.sort((x, y) => x.t - y.t);
      (inserts.get(fi) ?? inserts.set(fi, new Map()).get(fi)!).set(ci, hits);
      any = true;
    }
    if (!any) return;
    for (const [fi, corners] of inserts) {
      const f = m.faces[fi];
      const v: number[] = [], uv: V2[] = [];
      for (let i = 0; i < f.v.length; i++) {
        v.push(f.v[i]); uv.push(f.uv[i]);
        const h = corners.get(i);
        if (!h) continue;
        const u0 = f.uv[i], u1 = f.uv[(i + 1) % f.v.length];
        for (const { v: x, t } of h) if (!v.includes(x)) { v.push(x); uv.push([u0[0] + (u1[0] - u0[0]) * t, u0[1] + (u1[1] - u0[1]) * t]); }
      }
      m.faces[fi] = { v, uv };
    }
    m.changed();
  }
}

/** Merge the fragments of each original face (same source + plane) back into as few n-gons as possible. */
function mergeFragments(m: Mesh, src: number[], nrm: V3[], tol: number) {
  const faces = m.faces;
  // half-edge → face
  const he = new Map<string, number>();
  faces.forEach((f, fi) => { for (let i = 0; i < f.v.length; i++) he.set(`${f.v[i]},${f.v[(i + 1) % f.v.length]}`, fi); });
  // fragments of the same original face, or coplanar faces of either operand (fused flush faces)
  const planeD = faces.map((f, i) => dot(nrm[i], m.verts[f.v[0]]));
  const same = (x: number, y: number) => dot(nrm[x], nrm[y]) > 1 - 1e-6 && (src[x] === src[y] || Math.abs(planeD[x] - planeD[y]) < tol);
  // connected regions of same-source fragments
  const region = new Int32Array(faces.length).fill(-1);
  const regions: number[][] = [];
  for (let s = 0; s < faces.length; s++) {
    if (region[s] >= 0) continue;
    const r = regions.length; const list = [s]; region[s] = r;
    for (let qi = 0; qi < list.length; qi++) {
      const f = faces[list[qi]];
      for (let i = 0; i < f.v.length; i++) {
        const g = he.get(`${f.v[(i + 1) % f.v.length]},${f.v[i]}`);
        if (g !== undefined && region[g] < 0 && same(list[qi], g)) { region[g] = r; list.push(g); }
      }
    }
    regions.push(list);
  }
  const out: Face[] = [];
  for (const list of regions) {
    if (list.length === 1) { out.push(faces[list[0]]); continue; }
    const single = singleLoop(faces, list);
    if (single) { out.push(single); continue; }
    for (const f of greedyConvex(m, list.map((i) => faces[i]), nrm[list[0]], tol)) out.push(f);
  }
  m.faces = out;
  m.changed();
}

/** The region's outline as one face, if its boundary is a single simple loop. */
function singleLoop(faces: Face[], list: number[]): Face | null {
  const inner = new Set<string>();
  const all = new Map<string, V2>();
  for (const fi of list) { const f = faces[fi]; for (let i = 0; i < f.v.length; i++) all.set(`${f.v[i]},${f.v[(i + 1) % f.v.length]}`, f.uv[i]); }
  for (const k of all.keys()) { const [a, b] = k.split(','); if (all.has(`${b},${a}`)) inner.add(k); }
  const next = new Map<number, { to: number; uv: V2 }>();
  for (const [k, uv] of all) {
    if (inner.has(k)) continue;
    const [a, b] = k.split(',').map(Number);
    if (next.has(a)) return null; // pinched vertex
    next.set(a, { to: b, uv });
  }
  if (next.size < 3) return null;
  const start = next.keys().next().value as number;
  const v: number[] = [], uv: V2[] = [];
  let cur = start;
  do {
    const h = next.get(cur);
    if (!h) return null;
    v.push(cur); uv.push(h.uv);
    cur = h.to;
    if (v.length > next.size) return null;
  } while (cur !== start);
  return v.length === next.size ? { v, uv } : null;
}

/** Greedily merge adjacent coplanar faces while the result stays convex. */
function greedyConvex(m: Mesh, list: Face[], n: V3, tol: number): Face[] {
  let faces = list.map((f) => ({ v: f.v.slice(), uv: f.uv.slice() }));
  const convex = (v: number[]) => {
    for (let i = 0; i < v.length; i++) {
      const a = m.verts[v[i]], b = m.verts[v[(i + 1) % v.length]], c = m.verts[v[(i + 2) % v.length]];
      const ab = sub(b, a), bc = sub(c, b);
      if (dot(cross(ab, bc), n) < -tol * Math.max(Math.hypot(...ab), Math.hypot(...bc))) return false;
    }
    return true;
  };
  for (let changed = true, guard = 0; changed && guard < 64; guard++) {
    changed = false;
    const he = new Map<string, [number, number]>();
    faces.forEach((f, fi) => { for (let i = 0; i < f.v.length; i++) he.set(`${f.v[i]},${f.v[(i + 1) % f.v.length]}`, [fi, i]); });
    const dead = new Set<number>();
    for (let fi = 0; fi < faces.length; fi++) {
      if (dead.has(fi)) continue;
      const f = faces[fi];
      for (let i = 0; i < f.v.length; i++) {
        const a = f.v[i], b = f.v[(i + 1) % f.v.length];
        const o = he.get(`${b},${a}`);
        if (!o || o[0] === fi || dead.has(o[0])) continue;
        const g = faces[o[0]];
        const shared = f.v.filter((x) => g.v.includes(x)).length;
        if (shared !== 2) continue;
        // f from b around to a, then g from a (exclusive) around to b (exclusive)
        const v: number[] = [], uv: V2[] = [];
        for (let k = 0; k < f.v.length; k++) { const j = (i + 1 + k) % f.v.length; v.push(f.v[j]); uv.push(f.uv[j]); }
        const gi = o[1]; // g's corner holding b (edge b→a)
        for (let k = 2; k < g.v.length; k++) { const j = (gi + k) % g.v.length; v.push(g.v[j]); uv.push(g.uv[j]); }
        if (new Set(v).size !== v.length || !convex(v)) continue;
        faces[fi] = { v, uv };
        dead.add(o[0]);
        changed = true;
        break;
      }
      if (changed) break;
    }
    if (changed) faces = faces.filter((_, i) => !dead.has(i));
  }
  return faces;
}

/** Remove vertices that only sit in the middle of a straight edge run (two edges, collinear). */
export function dissolveCollinear(m: Mesh, tol: number) {
  const nb = new Map<number, Set<number>>();
  const add = (a: number, b: number) => { (nb.get(a) ?? nb.set(a, new Set()).get(a)!).add(b); };
  for (const f of m.faces) for (let i = 0; i < f.v.length; i++) { const a = f.v[i], b = f.v[(i + 1) % f.v.length]; add(a, b); add(b, a); }
  const drop = new Set<number>();
  for (const [v, s] of nb) {
    if (s.size !== 2) continue;
    const [a, b] = [...s];
    const pa = m.verts[a], pb = m.verts[b], pv = m.verts[v];
    const d = sub(pb, pa);
    const L2 = dot(d, d);
    if (L2 < tol * tol) continue;
    const t = dot(sub(pv, pa), d) / L2;
    const q = sub(pv, [pa[0] + d[0] * t, pa[1] + d[1] * t, pa[2] + d[2] * t]);
    if (t > 0 && t < 1 && dot(q, q) <= tol * tol) drop.add(v);
  }
  if (!drop.size) return;
  m.faces = m.faces.map((f) => {
    const v: number[] = [], uv: V2[] = [];
    f.v.forEach((x, i) => { if (!drop.has(x)) { v.push(x); uv.push(f.uv[i]); } });
    return v.length >= 3 ? { v, uv } : f;
  });
  m.changed();
}

// ------------------------------------------------------------------ slicing

export type SliceKeep = 'both' | 'above' | 'below';

/**
 * Cut a mesh with the plane n·p = d. Returns the part above (on the normal's
 * side) and below; with `fill`, the cut is capped so each half stays closed.
 */
export function slice(m: Mesh, n: V3, d: number, fill = true): { above: Mesh; below: Mesh } {
  const l = Math.hypot(n[0], n[1], n[2]) || 1;
  const nn: V3 = [n[0] / l, n[1] / l, n[2] / l];
  const dd = d / l;
  let size = 1e-3;
  for (const p of m.verts) size = Math.max(size, Math.abs(p[0]), Math.abs(p[1]), Math.abs(p[2]));
  const eps = size * 1e-6;
  const useW = m.groups.length > 0;
  const polys = toPolys(m, null, useW ? m.groups.map((_, i) => i) : null, 0, eps);
  const above: Poly[] = [], below: Poly[] = [], on: Poly[] = [];
  const pl: Plane = { n: nn, d: dd };
  for (const p of polys) split(pl, p, eps, on, on, above, below);
  // faces lying in the cut plane go with the side they face away from
  for (const p of on) (dot(p.n, nn) < 0 ? above : below).push(p);
  const half = (kept: Poly[], sign: 1 | -1) => {
    if (fill && kept.length) kept = kept.concat(capPolys(m, polys, { n: [nn[0] * sign, nn[1] * sign, nn[2] * sign], d: dd * sign }, eps, size));
    return polysToMesh(kept, m.groups, useW, eps, true);
  };
  return { above: half(above, 1), below: half(below, -1) };
}

/** A big square on the plane (facing away from the kept side), clipped to the inside of the mesh. */
function capPolys(m: Mesh, polys: Poly[], pl: Plane, eps: number, size: number): Poly[] {
  const n: V3 = [-pl.n[0], -pl.n[1], -pl.n[2]];
  const ref: V3 = Math.abs(n[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u0 = cross(ref, n); const ul = Math.hypot(...u0);
  const u: V3 = [u0[0] / ul, u0[1] / ul, u0[2] / ul];
  const v = cross(n, u);
  const c: V3 = [pl.n[0] * pl.d, pl.n[1] * pl.d, pl.n[2] * pl.d];
  const R = size * 4;
  const corner = (a: number, b: number): CV => ({
    p: [c[0] + u[0] * a + v[0] * b, c[1] + u[1] * a + v[1] * b, c[2] + u[2] * a + v[2] * b],
    // planar projection, one UV unit per mesh size
    uv: [0.5 + (dot(u, c) + a) / (2 * size), 0.5 + (dot(v, c) + b) / (2 * size)],
    w: null,
  });
  const quad: Poly = { v: [corner(-R, -R), corner(R, -R), corner(R, R), corner(-R, R)], n, d: dot(n, c), src: -1 };
  // orientation check: Newell normal of the corners must match n
  const raw = polyNormalRaw(quad.v.map((x) => x.p));
  if (dot(raw, n) < 0) quad.v.reverse();
  const inside = new Solid(polys, eps).cut([quad]).filter((f) => f.c === 'in').map((f) => f.p);
  // the cap's vertices pick up no weights; give them the nearest original vertex's weights
  if (m.groups.length) for (const p of inside) for (const cv of p.v) cv.w = nearestWeights(m, cv.p);
  return inside;
}

function nearestWeights(m: Mesh, p: V3): VW {
  let best = -1, bd = Infinity;
  for (let i = 0; i < m.verts.length; i++) { const q = m.verts[i]; const d = (q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2 + (q[2] - p[2]) ** 2; if (d < bd) { bd = d; best = i; } }
  return best >= 0 ? m.weightsOf(best).map(([g, w]) => [g, w] as [number, number]) : [];
}

// ------------------------------------------------------------------ analysis helpers

/** Signed volume of a closed mesh (positive when normals face out). */
export function meshVolume(m: Mesh): number {
  let vol = 0;
  for (const f of m.faces) {
    const a = m.verts[f.v[0]];
    for (let i = 1; i + 1 < f.v.length; i++) {
      const b = m.verts[f.v[i]], c = m.verts[f.v[i + 1]];
      vol += dot(a, cross(b, c)) / 6;
    }
  }
  return vol;
}

/** Surface area of all faces. */
export function meshArea(m: Mesh): number {
  let s = 0;
  for (const f of m.faces) { const r = polyNormalRaw(f.v.map((v) => m.verts[v])); s += Math.hypot(r[0], r[1], r[2]) / 2; }
  return s;
}

/** Edges not shared by exactly two faces (0 = watertight / manifold). */
export function nonManifoldEdges(m: Mesh): number {
  let n = 0;
  for (const e of m.edges) if (e.faces.length !== 2) n++;
  return n;
}

