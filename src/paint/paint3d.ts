/* ======================================================================
 * Painting on the 3D model.
 *
 * A dab is a sphere on the surface (object space). For every front-facing
 * triangle the sphere touches, the triangle's UV footprint is rasterised
 * and each texel gets coverage from its 3D distance to the dab centre. So
 * the brush has the same size in the world everywhere, crosses UV seams
 * and islands cleanly, and is not stretched by distorted UVs. Texels just
 * outside a triangle (half a texel or so) are covered too, which keeps
 * seams from showing as hairlines under bilinear filtering.
 * ==================================================================== */
import { Mesh } from '../core/mesh';
import { triangulateFace } from '../core/ops';
import { V3 } from '../core/vec';
import { mod } from './imageDoc';
import { Stroke, bayer } from './brush';

export interface PaintTris {
  n: number;
  /** 9 floats per triangle: P0, P1, P2 (object space). */
  P: Float32Array;
  /** 6 floats per triangle: UV0, UV1, UV2. */
  UV: Float32Array;
  /** 3 floats per triangle: unit normal. */
  N: Float32Array;
  /** 6 floats per triangle: AABB min / max. */
  box: Float32Array;
  face: Int32Array;
}

export function buildPaintTris(m: Mesh): PaintTris {
  const tris: number[][] = [];
  const faceIds: number[] = [];
  m.faces.forEach((f, fi) => {
    const t = f.v.length === 3 ? [[0, 1, 2]] : triangulateFace(m.verts, f.v);
    for (const c of t) { tris.push(c.map((k) => k)); faceIds.push(fi); tris[tris.length - 1].push(fi); }
  });
  const n = tris.length;
  const P = new Float32Array(n * 9), UV = new Float32Array(n * 6), N = new Float32Array(n * 3), box = new Float32Array(n * 6);
  for (let t = 0; t < n; t++) {
    const [c0, c1, c2, fi] = tris[t];
    const f = m.faces[fi];
    const cs = [c0, c1, c2];
    for (let k = 0; k < 3; k++) {
      const p = m.verts[f.v[cs[k]]], uv = f.uv[cs[k]];
      P[t * 9 + k * 3] = p[0]; P[t * 9 + k * 3 + 1] = p[1]; P[t * 9 + k * 3 + 2] = p[2];
      UV[t * 6 + k * 2] = uv[0]; UV[t * 6 + k * 2 + 1] = uv[1];
    }
    const o = t * 9;
    const e1x = P[o + 3] - P[o], e1y = P[o + 4] - P[o + 1], e1z = P[o + 5] - P[o + 2];
    const e2x = P[o + 6] - P[o], e2y = P[o + 7] - P[o + 1], e2z = P[o + 8] - P[o + 2];
    let nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    N[t * 3] = nx; N[t * 3 + 1] = ny; N[t * 3 + 2] = nz;
    for (let a = 0; a < 3; a++) {
      box[t * 6 + a] = Math.min(P[o + a], P[o + 3 + a], P[o + 6 + a]);
      box[t * 6 + 3 + a] = Math.max(P[o + a], P[o + 3 + a], P[o + 6 + a]);
    }
  }
  return { n, P, UV, N, box, face: Int32Array.from(faceIds) };
}

/** Whether a mesh has usable UVs (not all corners at one point). */
export function hasUVs(m: Mesh): boolean {
  let u0 = Infinity, v0 = Infinity, u1 = -Infinity, v1 = -Infinity;
  for (const f of m.faces) for (const uv of f.uv) { u0 = Math.min(u0, uv[0]); u1 = Math.max(u1, uv[0]); v0 = Math.min(v0, uv[1]); v1 = Math.max(v1, uv[1]); }
  return m.faces.length > 0 && u1 - u0 > 1e-6 && v1 - v0 > 1e-6;
}

export interface Dab3DOptions {
  hardness: number;
  flow: number;
  cap: number;
  /** Hard-edged coverage (pixel-art). */
  aliased: boolean;
  dither: number;
  /** Camera position in object space (perspective) … */
  camPos: V3 | null;
  /** … or view direction in object space (orthographic). */
  viewDir: V3 | null;
}

/* per-dab coverage accumulation (max over triangles, so shared edges don't double up) */
let accum = new Float32Array(0);
let touched = new Int32Array(1024);

/** Apply one spherical dab. Returns the number of texels touched. */
export function dab3D(s: Stroke, T: PaintTris, c: V3, r: number, o: Dab3DOptions): number {
  const doc = s.doc, W = doc.width, H = doc.height;
  if (accum.length !== W * H) accum = new Float32Array(W * H);
  let nt = 0;
  const r2 = r * r;
  const feather = Math.max(1e-9, r * (1 - o.hardness));
  const { P, UV, N, box } = T;
  for (let t = 0; t < T.n; t++) {
    const b = t * 6;
    // sphere vs AABB
    if (c[0] < box[b] - r || c[0] > box[b + 3] + r || c[1] < box[b + 1] - r || c[1] > box[b + 4] + r || c[2] < box[b + 2] - r || c[2] > box[b + 5] + r) continue;
    const o9 = t * 9;
    const nx = N[t * 3], ny = N[t * 3 + 1], nz = N[t * 3 + 2];
    // front-facing only
    if (o.camPos) { if (nx * (o.camPos[0] - P[o9]) + ny * (o.camPos[1] - P[o9 + 1]) + nz * (o.camPos[2] - P[o9 + 2]) <= 0) continue; }
    else if (o.viewDir && nx * o.viewDir[0] + ny * o.viewDir[1] + nz * o.viewDir[2] >= 0) continue;
    // plane distance
    const h = (c[0] - P[o9]) * nx + (c[1] - P[o9 + 1]) * ny + (c[2] - P[o9 + 2]) * nz;
    if (h * h > r2) continue;
    const e1x = P[o9 + 3] - P[o9], e1y = P[o9 + 4] - P[o9 + 1], e1z = P[o9 + 5] - P[o9 + 2];
    const e2x = P[o9 + 6] - P[o9], e2y = P[o9 + 7] - P[o9 + 1], e2z = P[o9 + 8] - P[o9 + 2];
    // texel-space triangle
    const u6 = t * 6;
    const t0x = UV[u6] * W, t0y = (1 - UV[u6 + 1]) * H;
    const t1x = UV[u6 + 2] * W - t0x, t1y = (1 - UV[u6 + 3]) * H - t0y;
    const t2x = UV[u6 + 4] * W - t0x, t2y = (1 - UV[u6 + 5]) * H - t0y;
    const det = t1x * t2y - t1y * t2x;
    if (Math.abs(det) < 1e-9) continue;
    // centre in barycentric (s, t) of the plane
    const dx = c[0] - P[o9], dy = c[1] - P[o9 + 1], dz = c[2] - P[o9 + 2];
    const d00 = e1x * e1x + e1y * e1y + e1z * e1z, d01 = e1x * e2x + e1y * e2y + e1z * e2z, d11 = e2x * e2x + e2y * e2y + e2z * e2z;
    const d20 = dx * e1x + dy * e1y + dz * e1z, d21 = dx * e2x + dy * e2y + dz * e2z;
    const den = d00 * d11 - d01 * d01;
    if (den <= 1e-20) continue;
    const cs = (d11 * d20 - d01 * d21) / den, ct = (d00 * d21 - d01 * d20) / den;
    // texel radius: |texel displacement| per unit of surface displacement (Frobenius bound)
    const gi00 = d11 / den, gi01 = -d01 / den, gi11 = d00 / den;
    // A = [t1 t2] * Ginv * [e1; e2]  (2x3)
    const m00 = t1x * gi00 + t2x * gi01, m01 = t1x * gi01 + t2x * gi11;
    const m10 = t1y * gi00 + t2y * gi01, m11 = t1y * gi01 + t2y * gi11;
    const a0 = m00 * e1x + m01 * e2x, a1 = m00 * e1y + m01 * e2y, a2 = m00 * e1z + m01 * e2z;
    const a3 = m10 * e1x + m11 * e2x, a4 = m10 * e1y + m11 * e2y, a5 = m10 * e1z + m11 * e2z;
    const scale = Math.sqrt(a0 * a0 + a1 * a1 + a2 * a2 + a3 * a3 + a4 * a4 + a5 * a5);
    const rp = Math.sqrt(Math.max(0, r2 - h * h));
    const rt = rp * scale + 1.5;
    const tcx = t0x + cs * t1x + ct * t2x, tcy = t0y + cs * t1y + ct * t2y;
    // texel bbox: brush footprint ∩ triangle footprint (+ bleed)
    const tminx = Math.min(0, t1x, t2x) + t0x - 1, tmaxx = Math.max(0, t1x, t2x) + t0x + 1;
    const tminy = Math.min(0, t1y, t2y) + t0y - 1, tmaxy = Math.max(0, t1y, t2y) + t0y + 1;
    const x0 = Math.floor(Math.max(tminx, tcx - rt)), x1 = Math.ceil(Math.min(tmaxx, tcx + rt));
    const y0 = Math.floor(Math.max(tminy, tcy - rt)), y1 = Math.ceil(Math.min(tmaxy, tcy + rt));
    if (x1 < x0 || y1 < y0) continue;
    // bleed tolerance in barycentric units: about 0.7 texel across the shortest altitude
    const l1 = Math.hypot(t1x, t1y), l2 = Math.hypot(t2x, t2y), l3 = Math.hypot(t2x - t1x, t2y - t1y);
    const area2 = Math.abs(det);
    const minAlt = area2 / Math.max(l1, l2, l3, 1e-9);
    const eps = Math.min(0.5, 0.7 / Math.max(minAlt, 1e-6));
    for (let y = y0; y <= y1; y++) {
      const qy = y + 0.5 - t0y;
      for (let x = x0; x <= x1; x++) {
        const qx = x + 0.5 - t0x;
        let bs = (qx * t2y - qy * t2x) / det, bt = (t1x * qy - t1y * qx) / det;
        const b0 = 1 - bs - bt;
        if (bs < -eps || bt < -eps || b0 < -eps) continue;
        // clamp onto the triangle for the 3D position of bleed texels
        if (bs < 0 || bt < 0 || b0 < 0) { bs = Math.max(0, bs); bt = Math.max(0, bt); const k = bs + bt; if (k > 1) { bs /= k; bt /= k; } }
        const px = P[o9] + bs * e1x + bt * e2x - c[0], py = P[o9 + 1] + bs * e1y + bt * e2y - c[1], pz = P[o9 + 2] + bs * e1z + bt * e2z - c[2];
        const dd = px * px + py * py + pz * pz;
        if (dd >= r2) continue;
        let f: number;
        if (o.aliased) f = 1;
        else { f = (r - Math.sqrt(dd)) / feather; if (f > 1) f = 1; else f = f * f * (3 - 2 * f); }
        const wx = mod(x, W), wy = mod(y, H);
        const idx = wy * W + wx;
        if (accum[idx] === 0) { if (nt >= touched.length) { const g = new Int32Array(touched.length * 2); g.set(touched); touched = g; } touched[nt++] = idx; }
        if (f > accum[idx]) accum[idx] = f;
      }
    }
  }
  for (let i = 0; i < nt; i++) {
    const idx = touched[i];
    const f = accum[idx];
    accum[idx] = 0;
    const x = idx % W, y = (idx - x) / W;
    if (o.aliased && o.dither < 1 && bayer(x, y) >= o.dither) continue;
    s.cover(x, y, f * o.flow, o.cap);
  }
  return nt;
}

/** Fill the UV footprint of one face (all its triangles) with full coverage. */
export function fillFace3D(s: Stroke, T: PaintTris, face: number, dither = 1) {
  const W = s.doc.width, H = s.doc.height;
  for (let t = 0; t < T.n; t++) {
    if (T.face[t] !== face) continue;
    const u6 = t * 6;
    const xs = [UVx(T, u6, 0, W), UVx(T, u6, 1, W), UVx(T, u6, 2, W)];
    const ys = [UVy(T, u6, 0, H), UVy(T, u6, 1, H), UVy(T, u6, 2, H)];
    const t1x = xs[1] - xs[0], t1y = ys[1] - ys[0], t2x = xs[2] - xs[0], t2y = ys[2] - ys[0];
    const det = t1x * t2y - t1y * t2x;
    if (Math.abs(det) < 1e-9) continue;
    const minAlt = Math.abs(det) / Math.max(Math.hypot(t1x, t1y), Math.hypot(t2x, t2y), Math.hypot(t2x - t1x, t2y - t1y), 1e-9);
    const eps = Math.min(0.5, 0.7 / Math.max(minAlt, 1e-6));
    for (let y = Math.floor(Math.min(...ys)) - 1; y <= Math.ceil(Math.max(...ys)) + 1; y++) for (let x = Math.floor(Math.min(...xs)) - 1; x <= Math.ceil(Math.max(...xs)) + 1; x++) {
      const qx = x + 0.5 - xs[0], qy = y + 0.5 - ys[0];
      const bs = (qx * t2y - qy * t2x) / det, bt = (t1x * qy - t1y * qx) / det;
      if (bs < -eps || bt < -eps || 1 - bs - bt < -eps) continue;
      const wx = mod(x, W), wy = mod(y, H);
      if (dither < 1 && bayer(wx, wy) >= dither) continue;
      s.cover(wx, wy, 1, 1);
    }
  }
}
const UVx = (T: PaintTris, u6: number, k: number, W: number) => T.UV[u6 + k * 2] * W;
const UVy = (T: PaintTris, u6: number, k: number, H: number) => (1 - T.UV[u6 + k * 2 + 1]) * H;
