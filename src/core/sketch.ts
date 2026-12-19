/**
 * Grease-pencil style sketches → solids.
 *
 * A sketch is a list of strokes in a drawing plane (2D plane coordinates). Each
 * stroke has a radius per point (pen pressure), closed strokes are filled and
 * eraser strokes cut away. To turn a sketch into geometry it is rasterised to
 * a mask (so any overlap, scribble or erased part just works), the mask's
 * outlines are traced, simplified and smoothed, and the regions (outlines
 * with holes) are extruded.
 */
import * as THREE from 'three';
import { Mesh } from './mesh';
import { V2, V3 } from './vec';
import { simplify, chaikin, dedupe, signedArea2 } from './shape';

export interface SketchStroke {
  pts: V2[];
  /** Radius at each point (plane units). */
  r: number[];
  /** Closed loop: the inside is filled too. */
  closed: boolean;
  /** Eraser: removes ink under it. */
  erase: boolean;
}

/** One solid piece: an outer outline (counter-clockwise) and its holes (clockwise). */
export interface Region { outer: V2[]; holes: V2[][] }

export interface SketchOptions {
  /** Scale applied to every stroke radius. */
  widthScale?: number;
  /** Chaikin smoothing passes on the traced outlines. */
  smooth?: number;
  /** Most cells along the longer side of the mask. */
  maxCells?: number;
}

export function strokeBounds(strokes: SketchStroke[], widthScale = 1): { lo: V2; hi: V2 } | null {
  let lo: V2 = [Infinity, Infinity], hi: V2 = [-Infinity, -Infinity];
  for (const s of strokes) {
    if (s.erase) continue;
    s.pts.forEach((p, i) => {
      const r = s.r[i] * widthScale;
      lo = [Math.min(lo[0], p[0] - r), Math.min(lo[1], p[1] - r)];
      hi = [Math.max(hi[0], p[0] + r), Math.max(hi[1], p[1] + r)];
    });
  }
  return lo[0] <= hi[0] ? { lo, hi } : null;
}

/** Trace a sketch into solid regions. */
export function sketchRegions(strokes: SketchStroke[], opts: SketchOptions = {}): Region[] {
  const ws = opts.widthScale ?? 1;
  const b = strokeBounds(strokes, ws);
  if (!b) return [];
  const W = b.hi[0] - b.lo[0], H = b.hi[1] - b.lo[1];
  const maxDim = Math.max(W, H);
  if (!(maxDim > 1e-9)) return [];
  let minR = Infinity;
  for (const s of strokes) if (!s.erase) for (const r of s.r) minR = Math.min(minR, r * ws);
  const maxCells = opts.maxCells ?? 900;
  // fine enough that the thinnest line is a few cells wide, coarse enough to stay quick
  const cell = Math.max(maxDim / maxCells, Math.min(maxDim / 160, minR / 1.6));
  const pad = 2;
  const x0 = b.lo[0] - pad * cell, y0 = b.lo[1] - pad * cell;
  const w = Math.ceil(W / cell) + pad * 2 + 1, h = Math.ceil(H / cell) + pad * 2 + 1;
  const grid = new Uint8Array(w * h);
  const gx = (a: number) => (a - x0) / cell - 0.5, gy = (v: number) => (v - y0) / cell - 0.5; // pixel-centre coords
  for (const s of strokes) {
    const val = s.erase ? 0 : 1;
    const pts = s.pts.map((p) => [gx(p[0]), gy(p[1])] as V2);
    const rs = s.r.map((r) => (r * (s.erase ? 1 : ws)) / cell);
    if (s.closed && pts.length >= 3) fillPolygon(grid, w, h, pts, val);
    if (pts.length === 1) capsule(grid, w, h, pts[0], pts[0], rs[0], rs[0], val);
    for (let i = 0; i + 1 < pts.length; i++) capsule(grid, w, h, pts[i], pts[i + 1], rs[i], rs[i + 1], val);
    if (s.closed && pts.length >= 3) capsule(grid, w, h, pts[pts.length - 1], pts[0], rs[rs.length - 1], rs[0], val);
  }
  const loops = traceMask(grid, w, h);
  const outers: V2[][] = [], holes: V2[][] = [];
  const smooth = Math.max(0, Math.round(opts.smooth ?? 1));
  for (const l of loops) {
    let p = l.map(([x, y]) => [x0 + x * cell, y0 + y * cell] as V2);
    const a = signedArea2(p) / 2;
    if (Math.abs(a) < cell * cell * 4) continue; // specks
    p = simplify(p, cell * 0.8);
    if (smooth) p = chaikin(p, smooth);
    p = dedupe(p, cell * 1e-3);
    if (p.length < 3) continue;
    (a > 0 ? outers : holes).push(p);
  }
  const regions: Region[] = outers.map((o) => ({ outer: o, holes: [] }));
  for (const hl of holes) {
    let best = -1, bestA = Infinity;
    regions.forEach((r, i) => {
      const a = Math.abs(signedArea2(r.outer));
      if (a < bestA && pointInPolygon(hl[0], r.outer)) { best = i; bestA = a; }
    });
    if (best >= 0) regions[best].holes.push(hl);
  }
  return regions;
}

export function pointInPolygon(p: V2, poly: V2[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j];
    if ((a[1] > p[1]) !== (b[1] > p[1]) && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) inside = !inside;
  }
  return inside;
}

/** Set every cell whose centre is within the (linearly varying) radius of segment a–b. */
function capsule(grid: Uint8Array, w: number, h: number, a: V2, b: V2, ra: number, rb: number, val: number) {
  const r = Math.max(ra, rb, 0.5);
  const xa = Math.max(0, Math.floor(Math.min(a[0], b[0]) - r)), xb = Math.min(w - 1, Math.ceil(Math.max(a[0], b[0]) + r));
  const ya = Math.max(0, Math.floor(Math.min(a[1], b[1]) - r)), yb = Math.min(h - 1, Math.ceil(Math.max(a[1], b[1]) + r));
  const dx = b[0] - a[0], dy = b[1] - a[1], L2 = dx * dx + dy * dy;
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) {
      const t = L2 > 1e-12 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / L2)) : 0;
      const px = a[0] + dx * t - x, py = a[1] + dy * t - y;
      const rr = Math.max(0.5, ra + (rb - ra) * t);
      if (px * px + py * py <= rr * rr) grid[y * w + x] = val;
    }
  }
}

/** Even-odd scanline fill at cell centres. */
function fillPolygon(grid: Uint8Array, w: number, h: number, p: V2[], val: number) {
  let ya = Infinity, yb = -Infinity;
  for (const q of p) { ya = Math.min(ya, q[1]); yb = Math.max(yb, q[1]); }
  const xs: number[] = [];
  for (let y = Math.max(0, Math.ceil(ya)); y <= Math.min(h - 1, Math.floor(yb)); y++) {
    xs.length = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
      const a = p[i], b = p[j];
      if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
    }
    xs.sort((m, n) => m - n);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      for (let x = Math.max(0, Math.ceil(xs[k])); x <= Math.min(w - 1, Math.floor(xs[k + 1])); x++) grid[y * w + x] = val;
    }
  }
}

/**
 * Outlines of the filled cells as closed loops of cell-corner coordinates
 * (cell (x, y) covers [x, x+1] × [y, y+1]). Outer outlines run counter-clockwise,
 * holes clockwise; cells touching only at a corner become separate loops.
 */
export function traceMask(grid: Uint8Array, w: number, h: number): [number, number][][] {
  const filled = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h && grid[y * w + x] === 1;
  // directed boundary edges with the inside on the left; dir 0 +x, 1 +y, 2 −x, 3 −y
  const ex: number[] = [], ey: number[] = [], ed: number[] = [];
  const out = new Map<number, number[]>();
  const key = (x: number, y: number) => y * (w + 1) + x;
  const add = (x: number, y: number, d: number) => {
    const id = ex.length;
    ex.push(x); ey.push(y); ed.push(d);
    const k = key(x, y);
    const l = out.get(k);
    if (l) l.push(id); else out.set(k, [id]);
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!filled(x, y)) continue;
    if (!filled(x, y - 1)) add(x, y, 0);
    if (!filled(x + 1, y)) add(x + 1, y, 1);
    if (!filled(x, y + 1)) add(x + 1, y + 1, 2);
    if (!filled(x - 1, y)) add(x, y + 1, 3);
  }
  const DX = [1, 0, -1, 0], DY = [0, 1, 0, -1];
  const used = new Uint8Array(ex.length);
  const loops: [number, number][][] = [];
  for (let s = 0; s < ex.length; s++) {
    if (used[s]) continue;
    const loop: [number, number][] = [];
    let e = s;
    while (!used[e]) {
      used[e] = 1;
      const d = ed[e];
      loop.push([ex[e], ey[e]]);
      const nx = ex[e] + DX[d], ny = ey[e] + DY[d];
      const cands = out.get(key(nx, ny)) ?? [];
      let next = -1;
      // left turn first keeps diagonal neighbours apart (simple loops)
      for (const want of [(d + 1) % 4, d, (d + 3) % 4]) {
        next = cands.find((c) => !used[c] && ed[c] === want) ?? -1;
        if (next >= 0) break;
      }
      if (next < 0) break;
      e = next;
    }
    // drop the points in the middle of straight runs
    const n = loop.length;
    const pts = loop.filter((p, i) => {
      const a = loop[(i + n - 1) % n], b = loop[(i + 1) % n];
      return (p[0] - a[0]) * (b[1] - p[1]) - (p[1] - a[1]) * (b[0] - p[0]) !== 0;
    });
    if (pts.length >= 3) loops.push(pts);
  }
  return loops;
}

/**
 * Extrude regions (outline + holes, in plane coordinates; local X = a, local Z = −b)
 * along +Y, or −Y for a negative depth. Regions without holes get n-gon caps;
 * regions with holes get triangulated caps.
 */
export function extrudeRegions(regions: Region[], opts: { depth: number; centered?: boolean; offset?: number }): Mesh {
  const m = new Mesh();
  const depth = Math.abs(opts.depth);
  const y0 = (opts.centered ? -depth / 2 : 0) + (opts.offset ?? 0), y1 = y0 + depth;
  let lo: V2 = [Infinity, Infinity], hi: V2 = [-Infinity, -Infinity];
  for (const r of regions) for (const p of r.outer) { lo = [Math.min(lo[0], p[0]), Math.min(lo[1], p[1])]; hi = [Math.max(hi[0], p[0]), Math.max(hi[1], p[1])]; }
  const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], 1e-9);
  const capUV = (p: V2): V2 => [(p[0] - lo[0]) / size, (p[1] - lo[1]) / size];
  const local = (p: V2, y: number): V3 => [p[0], y, 0 - p[1]];
  const flat = depth < 1e-9;
  const seam = (a: number, b: number) => m.seams.add(a < b ? `${a}_${b}` : `${b}_${a}`);
  for (const r of regions) {
    const outer = signedArea2(r.outer) < 0 ? r.outer.slice().reverse() : r.outer;
    const holes = r.holes.map((hl) => (signedArea2(hl) > 0 ? hl.slice().reverse() : hl));
    const loops = [outer, ...holes];
    const all = loops.flat();
    const bot = flat ? [] : loops.map((l) => l.map((p) => m.addVert(local(p, y0))));
    const top = loops.map((l) => l.map((p) => m.addVert(local(p, flat ? y0 : y1))));
    const T = top.flat(), B = bot.flat();
    if (!holes.length) {
      m.addFace(top[0], outer.map(capUV));
      if (!flat) m.addFace(bot[0].slice().reverse(), outer.slice().reverse().map(capUV));
    } else {
      const tris = THREE.ShapeUtils.triangulateShape(outer.map((p) => new THREE.Vector2(p[0], p[1])), holes.map((hl) => hl.map((p) => new THREE.Vector2(p[0], p[1]))));
      for (let [i, j, k] of tris) {
        if (signedArea2([all[i], all[j], all[k]]) < 0) [j, k] = [k, j];
        m.addFace([T[i], T[j], T[k]], [capUV(all[i]), capUV(all[j]), capUV(all[k])]);
        if (!flat) m.addFace([B[i], B[k], B[j]], [capUV(all[i]), capUV(all[k]), capUV(all[j])]);
      }
    }
    if (flat) continue;
    loops.forEach((l, li) => {
      const n = l.length, b = bot[li], t = top[li];
      const per = [0];
      for (let i = 0; i < n; i++) per.push(per[i] + Math.hypot(l[(i + 1) % n][0] - l[i][0], l[(i + 1) % n][1] - l[i][1]));
      const L = per[n] || 1, vs = Math.min(1, depth / L);
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        m.addFace([b[i], b[j], t[j], t[i]], [[per[i] / L, 0], [per[i + 1] / L, 0], [per[i + 1] / L, vs], [per[i] / L, vs]]);
        seam(b[i], b[j]); seam(t[i], t[j]);
      }
      seam(b[0], t[0]);
    });
  }
  if (opts.depth < 0) {
    for (const v of m.verts) v[1] = 2 * (opts.offset ?? 0) - v[1];
    for (const f of m.faces) { f.v.reverse(); f.uv.reverse(); }
  }
  m.changed();
  return m;
}
