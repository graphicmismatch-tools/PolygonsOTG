/**
 * 2D outlines → 3D solids: the geometry behind the Draw shape tool.
 *
 * Outlines are lists of 2D points in a drawing plane. `extrudeOutline` turns
 * one into a mesh in the plane's local frame (the plane is local XZ, the
 * extrusion goes along local +Y), with n-gon caps, quad walls and UVs.
 */
import { Mesh } from './mesh';
import { V2, V3 } from './vec';

export type ShapeKind = 'pencil' | 'poly' | 'rect' | 'circle';

export const SHAPE_LABEL: Record<ShapeKind, string> = { pencil: 'Pencil', poly: 'Polygon', rect: 'Rectangle', circle: 'Circle' };

/** Twice the signed area (positive = counter-clockwise). */
export function signedArea2(p: V2[]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) { const q = p[i], r = p[(i + 1) % p.length]; a += q[0] * r[1] - r[0] * q[1]; }
  return a;
}

/** Ramer–Douglas–Peucker simplification of an open run (keeps both ends). */
function rdp(p: V2[], tol: number): V2[] {
  if (p.length < 3) return p.slice();
  const keep = new Uint8Array(p.length);
  keep[0] = keep[p.length - 1] = 1;
  const stack: [number, number][] = [[0, p.length - 1]];
  while (stack.length) {
    const [i, j] = stack.pop()!;
    const a = p[i], b = p[j];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const L = Math.hypot(dx, dy);
    let best = -1, bd = tol;
    for (let k = i + 1; k < j; k++) {
      const d = L > 1e-12 ? Math.abs((p[k][0] - a[0]) * dy - (p[k][1] - a[1]) * dx) / L : Math.hypot(p[k][0] - a[0], p[k][1] - a[1]);
      if (d > bd) { bd = d; best = k; }
    }
    if (best >= 0) { keep[best] = 1; stack.push([i, best], [best, j]); }
  }
  return p.filter((_, i) => keep[i]);
}

/** Simplify a closed outline: split it at the point farthest from the start and simplify both halves. */
export function simplify(p: V2[], tol: number): V2[] {
  if (p.length < 4) return p.slice();
  let far = 1, fd = -1;
  for (let k = 1; k < p.length; k++) { const d = Math.hypot(p[k][0] - p[0][0], p[k][1] - p[0][1]); if (d > fd) { fd = d; far = k; } }
  const a = rdp(p.slice(0, far + 1), tol);
  const b = rdp(p.slice(far).concat([p[0]]), tol);
  const out = a.concat(b.slice(1, -1));
  return out.length >= 3 ? out : p.slice(0, 3);
}

/** Chaikin corner cutting on a closed outline (each pass doubles the points and rounds corners). */
export function chaikin(p: V2[], passes: number): V2[] {
  let r = p;
  for (let k = 0; k < passes; k++) {
    const n: V2[] = [];
    for (let i = 0; i < r.length; i++) {
      const a = r[i], b = r[(i + 1) % r.length];
      n.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    r = n;
  }
  return r;
}

/** Drop points closer than `eps` to their predecessor (and a duplicate closing point). */
export function dedupe(p: V2[], eps: number): V2[] {
  const out: V2[] = [];
  for (const q of p) { const l = out[out.length - 1]; if (!l || Math.hypot(q[0] - l[0], q[1] - l[1]) > eps) out.push(q); }
  while (out.length > 2 && Math.hypot(out[0][0] - out[out.length - 1][0], out[0][1] - out[out.length - 1][1]) <= eps) out.pop();
  return out;
}

/** Axis-aligned rectangle between two corners, optionally with rounded corners (0..1 of the short side's half). */
export function rectOutline(a: V2, b: V2, round = 0, segs = 6): V2[] {
  const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
  const r = Math.max(0, Math.min(1, round)) * Math.min(x1 - x0, y1 - y0) / 2;
  if (r < 1e-9) return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const out: V2[] = [];
  const corner = (cx: number, cy: number, start: number) => {
    for (let i = 0; i <= segs; i++) { const t = start + (i / segs) * (Math.PI / 2); out.push([cx + Math.cos(t) * r, cy + Math.sin(t) * r]); }
  };
  corner(x1 - r, y0 + r, -Math.PI / 2);
  corner(x1 - r, y1 - r, 0);
  corner(x0 + r, y1 - r, Math.PI / 2);
  corner(x0 + r, y0 + r, Math.PI);
  return dedupe(out, r * 1e-6);
}

export function circleOutline(c: V2, radius: number, segs: number): V2[] {
  const n = Math.max(3, Math.round(segs));
  return Array.from({ length: n }, (_, i) => { const t = (i / n) * Math.PI * 2; return [c[0] + Math.cos(t) * radius, c[1] + Math.sin(t) * radius] as V2; });
}

/** True if any two non-adjacent edges of the closed outline cross. */
export function selfIntersects(p: V2[]): boolean {
  const n = p.length;
  const cross = (a: V2, b: V2, c: V2) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  for (let i = 0; i < n; i++) {
    const a = p[i], b = p[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = p[j], d = p[(j + 1) % n];
      const d1 = cross(a, b, c), d2 = cross(a, b, d), d3 = cross(c, d, a), d4 = cross(c, d, b);
      if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
    }
  }
  return false;
}

export interface ExtrudeOptions {
  /** Height along +Y. 0 makes a flat face. */
  depth: number;
  /** Scale of the top outline relative to the bottom (1 = straight walls, 0 = a point). */
  taper?: number;
  /** Extrude half up, half down. */
  centered?: boolean;
  /** Close the ends (off: open walls only). */
  caps?: boolean;
  /** Shift the whole solid along Y (after a negative depth flips it to −Y). */
  offset?: number;
}

/**
 * Extrude a closed outline (local X = u, local Z = −v) into a mesh along +Y
 * (−Y for a negative depth). Winding is fixed automatically so normals face out.
 */
export function extrudeOutline(outline: V2[], opts: ExtrudeOptions): Mesh {
  const d = opts.depth;
  const m = extrudeUp(outline, { ...opts, depth: Math.abs(d) });
  if (d < 0) {
    for (const v of m.verts) v[1] = -v[1];
    for (const f of m.faces) { f.v.reverse(); f.uv.reverse(); }
  }
  if (opts.offset) for (const v of m.verts) v[1] += opts.offset;
  if (d < 0 || opts.offset) m.changed();
  return m;
}

function extrudeUp(outline: V2[], opts: ExtrudeOptions): Mesh {
  let pts = dedupe(outline, 1e-9);
  const m = new Mesh();
  if (pts.length < 3) return m;
  if (signedArea2(pts) < 0) pts = pts.slice().reverse();
  const n = pts.length;
  let lo: V2 = [Infinity, Infinity], hi: V2 = [-Infinity, -Infinity];
  for (const p of pts) { lo = [Math.min(lo[0], p[0]), Math.min(lo[1], p[1])]; hi = [Math.max(hi[0], p[0]), Math.max(hi[1], p[1])]; }
  const size = Math.max(hi[0] - lo[0], hi[1] - lo[1], 1e-9);
  const depth = Math.max(0, opts.depth);
  const taper = Math.max(0, opts.taper ?? 1);
  const y0 = opts.centered ? -depth / 2 : 0, y1 = y0 + depth;
  // CCW in (a, b) with local (a, ·, −b) is CCW seen from +Y
  const local = (p: V2, y: number, s = 1): V3 => [p[0] * s, y, 0 - p[1] * s];
  const capUV = (p: V2): V2 => [(p[0] - lo[0]) / size, (p[1] - lo[1]) / size];
  if (depth < 1e-9) {
    const v = pts.map((p) => m.addVert(local(p, 0)));
    m.addFace(v, pts.map(capUV));
    m.changed();
    return m;
  }
  const bot = pts.map((p) => m.addVert(local(p, y0)));
  const apex = taper < 1e-6;
  const top = apex ? [m.addVert([0, y1, 0])] : pts.map((p) => m.addVert(local(p, y1, taper)));
  if (opts.caps !== false) {
    m.addFace(bot.slice().reverse(), pts.slice().reverse().map(capUV));
    if (!apex) m.addFace(top, pts.map(capUV));
  }
  // walls: u runs along the perimeter, v up the side
  const per = [0];
  for (let i = 0; i < n; i++) per.push(per[i] + Math.hypot(pts[(i + 1) % n][0] - pts[i][0], pts[(i + 1) % n][1] - pts[i][1]));
  const L = per[n] || 1;
  const vs = Math.min(1, depth / L);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const u0 = per[i] / L, u1 = per[i + 1] / L;
    if (apex) m.addFace([bot[i], bot[j], top[0]], [[u0, 0], [u1, 0], [(u0 + u1) / 2, vs]]);
    else m.addFace([bot[i], bot[j], top[j], top[i]], [[u0, 0], [u1, 0], [u1, vs], [u0, vs]]);
  }
  // mark the outline edges as seams so the walls unwrap as one strip
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    m.seams.add(bot[i] < bot[j] ? `${bot[i]}_${bot[j]}` : `${bot[j]}_${bot[i]}`);
    if (!apex) m.seams.add(top[i] < top[j] ? `${top[i]}_${top[j]}` : `${top[j]}_${top[i]}`);
  }
  if (!apex) m.seams.add(bot[0] < top[0] ? `${bot[0]}_${top[0]}` : `${top[0]}_${bot[0]}`);
  m.changed();
  return m;
}
