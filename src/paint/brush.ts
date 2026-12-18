/* ======================================================================
 * Brush engine.
 *
 * A Stroke keeps a copy of the active layer from before the stroke and a
 * 16-bit coverage mask. Every dab raises the mask (never above the dab's
 * cap), and the output pixel is always recomputed from the untouched base
 * — so opacity never builds up within one stroke (Photoshop/Krita model),
 * shapes can be re-drawn live by resetting, and the undo patch is just the
 * base inside the touched rectangle.
 * ==================================================================== */
import { ImageDoc, Layer, LayerPatch, RGBA, Rect, copyRect, mod } from './imageDoc';

export type PaintTool = 'brush' | 'pencil' | 'eraser' | 'smudge' | 'blur' | 'fill' | 'picker' | 'line' | 'rect' | 'ellipse' | 'gradient' | 'select' | 'move';

export interface ToolOpts {
  /** Diameter in pixels. */
  size: number;
  /** 0 = very soft, 1 = hard edge. */
  hardness: number;
  opacity: number;
  /** Per-dab strength (soft brushes build up toward opacity). */
  flow: number;
  /** Dab spacing as a fraction of the diameter. */
  spacing: number;
  shape: 'round' | 'square';
  pressureSize: boolean;
  pressureOpacity: boolean;
  /** Pencil: remove L-shaped corners from 1px lines. */
  pixelPerfect: boolean;
  /** Pencil / gradient: ordered-dither density, 1 = solid. */
  dither: number;
  /** Fill: per-channel tolerance 0..255. */
  tolerance: number;
  contiguous: boolean;
  /** Fill / picker read the merged image instead of the active layer. */
  sampleMerged: boolean;
  /** Shapes are filled instead of outlined. */
  filled: boolean;
}

export const defaultToolOpts = (): ToolOpts => ({
  size: 12, hardness: 0.6, opacity: 1, flow: 1, spacing: 0.12, shape: 'round',
  pressureSize: true, pressureOpacity: false, pixelPerfect: true, dither: 1,
  tolerance: 24, contiguous: true, sampleMerged: true, filled: false,
});

/** 4x4 Bayer matrix (0..15) for ordered dithering. */
export const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
export const bayer = (x: number, y: number) => (BAYER4[(y & 3) * 4 + (x & 3)] + 0.5) / 16;

/* ------------------------------------------------------------------ scratch buffers (reused per document) */
const scratch = new WeakMap<ImageDoc, { base: Uint8ClampedArray; mask: Uint16Array }>();
function getScratch(doc: ImageDoc) {
  const n = doc.width * doc.height;
  let s = scratch.get(doc);
  if (!s || s.mask.length !== n) { s = { base: new Uint8ClampedArray(n * 4), mask: new Uint16Array(n) }; scratch.set(doc, s); }
  return s;
}

export type StrokeMode = 'paint' | 'erase' | 'direct';

export interface StrokeOptions {
  mode: StrokeMode;
  color?: RGBA;
  /** Overall stroke opacity 0..1. */
  opacity?: number;
}

export class Stroke {
  readonly layer: Layer;
  readonly base: Uint8ClampedArray;
  readonly mask: Uint16Array;
  mode: StrokeMode;
  color: RGBA;
  opacity: number;
  bounds: Rect | null = null;
  private bx0 = Infinity; private by0 = Infinity; private bx1 = -Infinity; private by1 = -Infinity;
  private W: number; private H: number;
  private lockAlpha: boolean;
  private sel: Rect | null;
  private wrap: boolean;
  /** Pixel-perfect bookkeeping (last stamped single pixels). */
  private ppTrail: number[] = [];
  done = false;

  constructor(public doc: ImageDoc, o: StrokeOptions) {
    this.layer = doc.layer;
    const s = getScratch(doc);
    this.base = s.base;
    this.mask = s.mask;
    this.base.set(this.layer.data);
    this.mode = o.mode;
    this.color = o.color ?? [0, 0, 0, 255];
    this.opacity = o.opacity ?? 1;
    this.W = doc.width; this.H = doc.height;
    this.lockAlpha = this.layer.lockAlpha;
    this.sel = doc.selection;
    this.wrap = doc.wrap;
  }

  /** Map to a valid pixel index (wrapping / clipping / selection), or -1. */
  index(x: number, y: number): number {
    if (this.wrap) { x = mod(x, this.W); y = mod(y, this.H); }
    else if (x < 0 || y < 0 || x >= this.W || y >= this.H) return -1;
    const s = this.sel;
    if (s && (x < s.x || y < s.y || x >= s.x + s.w || y >= s.y + s.h)) return -1;
    if (x < this.bx0) this.bx0 = x; if (x > this.bx1) this.bx1 = x;
    if (y < this.by0) this.by0 = y; if (y > this.by1) this.by1 = y;
    return y * this.W + x;
  }

  /** Raise coverage at a pixel toward `cap` by `cov` (both 0..1) and update the layer. */
  cover(x: number, y: number, cov: number, cap = 1) {
    if (cov <= 0) return;
    const i = this.index(x, y);
    if (i < 0) return;
    const m = this.mask[i] / 65535;
    if (m >= cap) return;
    const nm = Math.min(cap, m + cov * (cap - m));
    this.mask[i] = Math.round(nm * 65535);
    this.applyAt(i, nm);
  }

  /** Set coverage to an exact value (shapes re-drawn from scratch). */
  setCoverage(x: number, y: number, a: number) {
    const i = this.index(x, y);
    if (i < 0) return;
    const m = this.mask[i] / 65535;
    if (a <= m) return;
    this.mask[i] = Math.round(a * 65535);
    this.applyAt(i, a);
  }

  /** Clear a pixel's coverage, restoring it from the base. */
  uncover(x: number, y: number) {
    const i = this.index(x, y);
    if (i < 0) return;
    this.mask[i] = 0;
    const p = i * 4, d = this.layer.data, b = this.base;
    d[p] = b[p]; d[p + 1] = b[p + 1]; d[p + 2] = b[p + 2]; d[p + 3] = b[p + 3];
  }

  private applyAt(i: number, m: number) { this.blendAt(i, this.color, m * this.opacity); }

  /** Blend `c` (with its own alpha) at strength `a` over the base pixel i. */
  blendAt(i: number, c: RGBA | number[], a: number) {
    const p = i * 4, d = this.layer.data, b = this.base;
    const ba = b[p + 3] / 255;
    if (this.mode === 'erase') {
      d[p] = b[p]; d[p + 1] = b[p + 1]; d[p + 2] = b[p + 2];
      d[p + 3] = b[p + 3] * (1 - a);
      return;
    }
    const sa = a * (c[3] / 255);
    if (this.lockAlpha) {
      d[p] = b[p] + (c[0] - b[p]) * sa;
      d[p + 1] = b[p + 1] + (c[1] - b[p + 1]) * sa;
      d[p + 2] = b[p + 2] + (c[2] - b[p + 2]) * sa;
      d[p + 3] = b[p + 3];
      return;
    }
    const oa = sa + ba * (1 - sa);
    if (oa <= 0) { d[p] = d[p + 1] = d[p + 2] = d[p + 3] = 0; return; }
    const k = ba * (1 - sa);
    d[p] = (c[0] * sa + b[p] * k) / oa;
    d[p + 1] = (c[1] * sa + b[p + 1] * k) / oa;
    d[p + 2] = (c[2] * sa + b[p + 2] * k) / oa;
    d[p + 3] = oa * 255;
  }

  /* -------------------------------------------------------------- dabs */
  /** Soft round (or square) anti-aliased dab. cx/cy in pixel units (pixel centres at i + 0.5). */
  dabSoft(cx: number, cy: number, radius: number, hardness: number, flow: number, cap: number, shape: 'round' | 'square' = 'round') {
    if (radius < 0.6) { this.cover(Math.floor(cx), Math.floor(cy), flow, cap); return; }
    const feather = Math.max(1, radius * (1 - hardness));
    const x0 = Math.floor(cx - radius), x1 = Math.ceil(cx + radius), y0 = Math.floor(cy - radius), y1 = Math.ceil(cy + radius);
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - cx;
        const dist = shape === 'square' ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.sqrt(dx * dx + dy * dy);
        let f = (radius - dist) / feather;
        if (f <= 0) continue;
        if (f > 1) f = 1; else f = f * f * (3 - 2 * f);
        this.cover(x, y, f * flow, cap);
      }
    }
  }

  /** Aliased stamp of N×N pixels (pixel art pencil). */
  dabPixel(cx: number, cy: number, size: number, shape: 'round' | 'square', cap: number, dither = 1) {
    const n = Math.max(1, Math.round(size));
    const x0 = Math.floor(cx - n / 2 + 0.5), y0 = Math.floor(cy - n / 2 + 0.5);
    if (n === 1) { this.pixel(x0, y0, cap, dither); return; }
    const c = n / 2, r2 = (n / 2 - 0.1) ** 2;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      if (shape === 'round') { const dx = i + 0.5 - c, dy = j + 0.5 - c; if (dx * dx + dy * dy > r2) continue; }
      this.pixel(x0 + i, y0 + j, cap, dither);
    }
  }

  private pixel(x: number, y: number, cap: number, dither: number) {
    if (dither < 1) {
      const wx = this.wrap ? mod(x, this.W) : x, wy = this.wrap ? mod(y, this.H) : y;
      if (bayer(wx, wy) >= dither) return;
    }
    this.cover(x, y, 1, cap);
  }

  /** Single-pixel stamp with pixel-perfect L-corner removal. */
  pixelPerfect(x: number, y: number, cap: number, dither: number) {
    const t = this.ppTrail;
    const n = t.length;
    if (n >= 2 && t[n - 2] === x && t[n - 1] === y) return;
    this.pixel(x, y, cap, dither);
    t.push(x, y);
    if (t.length >= 6) {
      const [ax, ay, bx, by, cx, cy] = t.slice(-6);
      if (Math.abs(ax - cx) === 1 && Math.abs(ay - cy) === 1 && (bx === ax || by === ay) && (bx === cx || by === cy)) {
        this.uncover(bx, by);
        t.splice(t.length - 4, 2); // drop the corner
      }
    }
    if (t.length > 12) t.splice(0, t.length - 12);
  }

  /** Reset the stroke to its starting state (for live shape previews). */
  reset() {
    if (this.bx1 < this.bx0) return;
    const W = this.W;
    for (let y = this.by0; y <= this.by1; y++) {
      const s = (y * W + this.bx0), e = (y * W + this.bx1 + 1);
      this.layer.data.set(this.base.subarray(s * 4, e * 4), s * 4);
      this.mask.fill(0, s, e);
    }
    this.markDirty();
    this.ppTrail = [];
  }

  /** Rectangle touched so far (pixel units). */
  touched(): Rect | null {
    if (this.bx1 < this.bx0) return null;
    return { x: this.bx0, y: this.by0, w: this.bx1 - this.bx0 + 1, h: this.by1 - this.by0 + 1 };
  }

  /** Flag the touched area as needing a redraw. Call after a batch of dabs. */
  markDirty() { const r = this.touched(); if (r) this.doc.markDirty(r); }

  /** End the stroke: returns an undo patch, or null if nothing changed. */
  finish(): LayerPatch | null {
    if (this.done) return null;
    this.done = true;
    const r = this.touched();
    if (!r) return null;
    const W = this.W;
    for (let y = r.y; y < r.y + r.h; y++) this.mask.fill(0, y * W + r.x, y * W + r.x + r.w);
    const before = copyRect(this.base, W, r), after = copyRect(this.layer.data, W, r);
    // nothing actually changed (e.g. erasing transparency)?
    let same = true;
    for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) { same = false; break; }
    this.doc.markDirty(r);
    if (same) return null;
    this.layer.version++;
    return { layerId: this.layer.id, rect: r, before, after };
  }

  cancel() {
    if (this.done) return;
    this.reset();
    this.done = true;
  }
}

/* ------------------------------------------------------------------ freehand strokes */
export interface StrokePoint { x: number; y: number; p: number }

/**
 * Freehand painting driver: spaces dabs along the pointer path. Works for
 * brush, pencil, eraser, smudge and blur.
 */
export class FreehandStroke {
  stroke: Stroke;
  private last: StrokePoint | null = null;
  private residue = 0;
  private carry: Float32Array | null = null;
  private carrySize = 0;
  /** Extra stamp positions for symmetry (pixel x mirrored etc). */
  mirrorX = false;
  mirrorY = false;

  constructor(public doc: ImageDoc, public tool: PaintTool, public o: ToolOpts, color: RGBA) {
    const mode: StrokeMode = tool === 'eraser' ? 'erase' : tool === 'smudge' || tool === 'blur' ? 'direct' : 'paint';
    this.stroke = new Stroke(doc, { mode, color, opacity: tool === 'smudge' || tool === 'blur' ? 1 : o.opacity });
  }

  private get aliased() { return this.tool === 'pencil' || (this.tool === 'eraser' && this.doc.pixelArt); }

  add(pt: StrokePoint) {
    if (!this.last) { this.stamp(pt); this.last = pt; this.stroke.markDirty(); return; }
    const a = this.last;
    if (this.aliased) {
      // Bresenham between pixel cells so 1px lines have no gaps
      let x0 = Math.floor(a.x), y0 = Math.floor(a.y);
      const x1 = Math.floor(pt.x), y1 = Math.floor(pt.y);
      const dx = Math.abs(x1 - x0), dy = -Math.abs(y1 - y0), sx = x0 < x1 ? 1 : -1, sy = y0 < y1 ? 1 : -1;
      let err = dx + dy;
      const steps = Math.max(dx, -dy) || 1;
      let k = 0;
      for (;;) {
        if (x0 !== Math.floor(a.x) || y0 !== Math.floor(a.y)) this.stamp({ x: x0 + 0.5, y: y0 + 0.5, p: a.p + (pt.p - a.p) * (k / steps) });
        if (x0 === x1 && y0 === y1) break;
        const e2 = 2 * err;
        if (e2 >= dy) { err += dy; x0 += sx; }
        if (e2 <= dx) { err += dx; y0 += sy; }
        k++;
      }
      this.last = pt;
      this.stroke.markDirty();
      return;
    }
    const d = Math.hypot(pt.x - a.x, pt.y - a.y);
    const step = Math.max(0.5, this.o.spacing * this.sizeAt(Math.max(a.p, pt.p)));
    let t = step - this.residue;
    while (t <= d) {
      const k = t / d;
      this.stamp({ x: a.x + (pt.x - a.x) * k, y: a.y + (pt.y - a.y) * k, p: a.p + (pt.p - a.p) * k });
      t += step;
    }
    this.residue = d - (t - step);
    this.last = pt;
    this.stroke.markDirty();
  }

  private sizeAt(p: number) { return Math.max(1, this.o.size * (this.o.pressureSize ? Math.max(0.08, p) : 1)); }

  private stamp(pt: StrokePoint) {
    const pts: [number, number][] = [[pt.x, pt.y]];
    const W = this.doc.width, H = this.doc.height;
    if (this.mirrorX) pts.push([W - pt.x, pt.y]);
    if (this.mirrorY) for (const q of pts.slice()) pts.push([q[0], H - q[1]]);
    for (const [x, y] of pts) this.stampAt(x, y, pt.p);
  }

  private stampAt(x: number, y: number, p: number) {
    const o = this.o, s = this.stroke;
    const cap = o.pressureOpacity ? Math.max(0.02, p) : 1;
    if (this.tool === 'smudge') return this.smudgeDab(x, y, this.sizeAt(p) / 2, o.opacity * (o.pressureOpacity ? p : 1));
    if (this.tool === 'blur') return this.blurDab(x, y, this.sizeAt(p) / 2, o.opacity * (o.pressureOpacity ? p : 1));
    if (this.aliased) {
      const size = this.tool === 'pencil' && o.pressureSize ? Math.max(1, Math.round(this.sizeAt(p))) : Math.max(1, Math.round(o.size));
      if (size === 1 && o.pixelPerfect && !this.mirrorX && !this.mirrorY) s.pixelPerfect(Math.floor(x), Math.floor(y), cap, this.tool === 'pencil' ? o.dither : 1);
      else s.dabPixel(x, y, size, o.shape, cap, this.tool === 'pencil' ? o.dither : 1);
      return;
    }
    s.dabSoft(x, y, this.sizeAt(p) / 2, o.hardness, o.flow, cap, o.shape);
  }

  /** Smudge: drag colour along with a carried (premultiplied) sample. */
  private smudgeDab(cx: number, cy: number, r: number, strength: number) {
    const s = this.stroke, d = s.layer.data;
    const n = Math.max(1, Math.ceil(r * 2));
    const x0 = Math.floor(cx - n / 2), y0 = Math.floor(cy - n / 2);
    if (!this.carry || this.carrySize !== n) {
      // first dab (or size change): pick up the colour under the brush
      this.carry = new Float32Array(n * n * 4);
      this.carrySize = n;
      for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
        const idx = s.index(x0 + i, y0 + j);
        const c = (j * n + i) * 4;
        if (idx < 0) continue;
        const a = d[idx * 4 + 3] / 255;
        this.carry[c] = d[idx * 4] * a; this.carry[c + 1] = d[idx * 4 + 1] * a; this.carry[c + 2] = d[idx * 4 + 2] * a; this.carry[c + 3] = a;
      }
      return;
    }
    const C = this.carry;
    const feather = Math.max(1, r * 0.6);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const dist = Math.hypot(x0 + i + 0.5 - cx, y0 + j + 0.5 - cy);
      let f = (r - dist) / feather;
      if (f <= 0) continue;
      f = Math.min(1, f); f = f * f * (3 - 2 * f);
      const idx = s.index(x0 + i, y0 + j);
      if (idx < 0) continue;
      const p = idx * 4, c = (j * n + i) * 4;
      const a = d[p + 3] / 255;
      const pr = d[p] * a, pg = d[p + 1] * a, pb = d[p + 2] * a;
      const w = f * strength;
      const nr = pr + (C[c] - pr) * w, ng = pg + (C[c + 1] - pg) * w, nb = pb + (C[c + 2] - pb) * w, na = a + (C[c + 3] - a) * w;
      // the carried colour slowly picks up what it passes over
      const pick = 1 - strength * 0.92;
      C[c] += (pr - C[c]) * pick * f; C[c + 1] += (pg - C[c + 1]) * pick * f; C[c + 2] += (pb - C[c + 2]) * pick * f; C[c + 3] += (a - C[c + 3]) * pick * f;
      if (s.doc.layer.lockAlpha) { const ka = a > 0 ? a : 1; d[p] = nr / ka; d[p + 1] = ng / ka; d[p + 2] = nb / ka; continue; }
      if (na > 0.001) { d[p] = nr / na; d[p + 1] = ng / na; d[p + 2] = nb / na; d[p + 3] = na * 255; }
      else d[p + 3] = 0;
    }
  }

  /** Blur: 3×3 box average (premultiplied) mixed in by the falloff. */
  private blurDab(cx: number, cy: number, r: number, strength: number) {
    const s = this.stroke, d = s.layer.data, W = this.doc.width, H = this.doc.height;
    const x0 = Math.floor(cx - r) - 1, y0 = Math.floor(cy - r) - 1, n = Math.ceil(r * 2) + 3;
    const src = new Float32Array(n * n * 4);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      let x = x0 + i, y = y0 + j;
      if (this.doc.wrap) { x = mod(x, W); y = mod(y, H); } else { x = Math.max(0, Math.min(W - 1, x)); y = Math.max(0, Math.min(H - 1, y)); }
      const p = (y * W + x) * 4, c = (j * n + i) * 4, a = d[p + 3] / 255;
      src[c] = d[p] * a; src[c + 1] = d[p + 1] * a; src[c + 2] = d[p + 2] * a; src[c + 3] = a;
    }
    const feather = Math.max(1, r * 0.5);
    for (let j = 1; j < n - 1; j++) for (let i = 1; i < n - 1; i++) {
      const dist = Math.hypot(x0 + i + 0.5 - cx, y0 + j + 0.5 - cy);
      let f = (r - dist) / feather;
      if (f <= 0) continue;
      f = Math.min(1, f) * strength;
      const idx = s.index(x0 + i, y0 + j);
      if (idx < 0) continue;
      let ar = 0, ag = 0, ab = 0, aa = 0;
      for (let v = -1; v <= 1; v++) for (let u = -1; u <= 1; u++) { const c = ((j + v) * n + i + u) * 4; ar += src[c]; ag += src[c + 1]; ab += src[c + 2]; aa += src[c + 3]; }
      ar /= 9; ag /= 9; ab /= 9; aa /= 9;
      const c = (j * n + i) * 4, p = idx * 4;
      const nr = src[c] + (ar - src[c]) * f, ng = src[c + 1] + (ag - src[c + 1]) * f, nb = src[c + 2] + (ab - src[c + 2]) * f;
      const na = s.doc.layer.lockAlpha ? src[c + 3] : src[c + 3] + (aa - src[c + 3]) * f;
      if (na > 0.001) { d[p] = nr / na; d[p + 1] = ng / na; d[p + 2] = nb / na; d[p + 3] = na * 255; } else d[p + 3] = 0;
    }
  }

  finish() { return this.stroke.finish(); }
  cancel() { this.stroke.cancel(); }
}

/* ------------------------------------------------------------------ flood fill */
/** Pixels to fill (1 = fill) starting at (sx, sy). */
export function fillRegion(doc: ImageDoc, sx: number, sy: number, tolerance: number, contiguous: boolean, merged: boolean): Uint8Array | null {
  const W = doc.width, H = doc.height;
  sx = Math.floor(sx); sy = Math.floor(sy);
  if (doc.wrap) { sx = mod(sx, W); sy = mod(sy, H); }
  if (sx < 0 || sy < 0 || sx >= W || sy >= H) return null;
  const ref = merged ? doc.composite() : doc.layer.data;
  const si = (sy * W + sx) * 4;
  const t0 = ref[si], t1 = ref[si + 1], t2 = ref[si + 2], t3 = ref[si + 3];
  const tol = Math.max(0, tolerance);
  const match = (i: number) => {
    const p = i * 4;
    // fully transparent pixels match each other regardless of their hidden colour
    if (t3 === 0 && ref[p + 3] <= tol) return true;
    return Math.abs(ref[p] - t0) <= tol && Math.abs(ref[p + 1] - t1) <= tol && Math.abs(ref[p + 2] - t2) <= tol && Math.abs(ref[p + 3] - t3) <= tol;
  };
  const out = new Uint8Array(W * H);
  const sel = doc.selection;
  const inSel = (x: number, y: number) => !sel || (x >= sel.x && y >= sel.y && x < sel.x + sel.w && y < sel.y + sel.h);
  if (!contiguous) {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (inSel(x, y) && match(y * W + x)) out[y * W + x] = 1;
    return out;
  }
  if (!inSel(sx, sy)) return null;
  // scanline flood fill
  const stack: number[] = [sx, sy];
  while (stack.length) {
    const y = stack.pop()!, x = stack.pop()!;
    let l = x;
    while (l > 0 && !out[y * W + l - 1] && inSel(l - 1, y) && match(y * W + l - 1)) l--;
    let r = x;
    while (r < W - 1 && !out[y * W + r + 1] && inSel(r + 1, y) && match(y * W + r + 1)) r++;
    for (let i = l; i <= r; i++) out[y * W + i] = 1;
    for (const ny of [y - 1, y + 1]) {
      const wy = doc.wrap ? mod(ny, H) : ny;
      if (wy < 0 || wy >= H) continue;
      let inRun = false;
      for (let i = l; i <= r; i++) {
        const k = wy * W + i;
        const ok = !out[k] && inSel(i, wy) && match(k);
        if (ok && !inRun) { stack.push(i, wy); inRun = true; } else if (!ok) inRun = false;
      }
    }
    if (doc.wrap) {
      // horizontal wrap: continue across the left/right edge
      if (l === 0 && !out[y * W + W - 1] && match(y * W + W - 1)) stack.push(W - 1, y);
      if (r === W - 1 && !out[y * W] && match(y * W)) stack.push(0, y);
    }
  }
  return out;
}

export function floodFill(doc: ImageDoc, x: number, y: number, color: RGBA, o: ToolOpts): LayerPatch | null {
  const region = fillRegion(doc, x, y, o.tolerance, o.contiguous, o.sampleMerged);
  if (!region) return null;
  const s = new Stroke(doc, { mode: 'paint', color, opacity: o.opacity });
  const W = doc.width;
  for (let i = 0; i < region.length; i++) {
    if (!region[i]) continue;
    const px = i % W, py = (i - px) / W;
    if (o.dither < 1 && bayer(px, py) >= o.dither) continue;
    s.cover(px, py, 1, 1);
  }
  return s.finish();
}

/* ------------------------------------------------------------------ shapes, gradient, move */
export type ShapeKind = 'line' | 'rect' | 'ellipse';

/** Redraw a shape into a stroke from scratch (call stroke.reset() first). */
export function drawShape(s: Stroke, kind: ShapeKind, x0: number, y0: number, x1: number, y1: number, o: ToolOpts, aliased: boolean) {
  const size = Math.max(1, aliased ? Math.round(o.size) : o.size);
  const stampLine = (ax: number, ay: number, bx: number, by: number) => {
    if (aliased) {
      let px = Math.floor(ax), py = Math.floor(ay);
      const qx = Math.floor(bx), qy = Math.floor(by);
      const dx = Math.abs(qx - px), dy = -Math.abs(qy - py), sx = px < qx ? 1 : -1, sy = py < qy ? 1 : -1;
      let err = dx + dy;
      for (;;) {
        s.dabPixel(px + 0.5, py + 0.5, size, o.shape, 1, o.dither);
        if (px === qx && py === qy) break;
        const e2 = 2 * err;
        if (e2 >= dy) { err += dy; px += sx; }
        if (e2 <= dx) { err += dx; py += sy; }
      }
      return;
    }
    const d = Math.hypot(bx - ax, by - ay);
    const step = Math.max(0.5, size * 0.1);
    for (let t = 0; t <= d; t += step) { const k = d ? t / d : 0; s.dabSoft(ax + (bx - ax) * k, ay + (by - ay) * k, size / 2, Math.max(0.8, o.hardness), 1, 1); }
    s.dabSoft(bx, by, size / 2, Math.max(0.8, o.hardness), 1, 1);
  };
  if (kind === 'line') { stampLine(x0, y0, x1, y1); return; }
  const lx = Math.min(x0, x1), rx = Math.max(x0, x1), ty = Math.min(y0, y1), by = Math.max(y0, y1);
  if (kind === 'rect') {
    if (o.filled) {
      for (let y = Math.floor(ty); y <= Math.floor(by); y++) for (let x = Math.floor(lx); x <= Math.floor(rx); x++) {
        if (o.dither < 1 && bayer(x, y) >= o.dither) continue;
        s.cover(x, y, 1, 1);
      }
      return;
    }
    if (aliased) {
      const a = Math.floor(lx) + 0.5, b = Math.floor(rx) + 0.5, c = Math.floor(ty) + 0.5, d = Math.floor(by) + 0.5;
      stampLine(a, c, b, c); stampLine(b, c, b, d); stampLine(b, d, a, d); stampLine(a, d, a, c);
    } else { stampLine(lx, ty, rx, ty); stampLine(rx, ty, rx, by); stampLine(rx, by, lx, by); stampLine(lx, by, lx, ty); }
    return;
  }
  // ellipse
  const cx = (lx + rx) / 2, cy = (ty + by) / 2, ax = Math.max(0.5, (rx - lx) / 2), ay = Math.max(0.5, (by - ty) / 2);
  if (o.filled) {
    for (let y = Math.floor(ty); y <= Math.floor(by); y++) {
      const dy = (y + 0.5 - cy) / ay;
      if (Math.abs(dy) > 1) continue;
      const half = ax * Math.sqrt(1 - dy * dy);
      for (let x = Math.floor(cx - half); x <= Math.floor(cx + half); x++) {
        if (!aliased) {
          // soft edge
          const dx = (x + 0.5 - cx) / ax, r = Math.sqrt(dx * dx + dy * dy);
          const edge = (1 - r) * Math.min(ax, ay);
          if (edge <= 0) continue;
          s.cover(x, y, Math.min(1, edge + 0.5), 1);
        } else if (o.dither >= 1 || bayer(x, y) < o.dither) s.cover(x, y, 1, 1);
      }
    }
    return;
  }
  const steps = Math.max(16, Math.ceil(Math.PI * (ax + ay) * 2));
  let px = cx + ax, py = cy;
  for (let i = 1; i <= steps; i++) {
    const t = (i / steps) * Math.PI * 2;
    const nx = cx + Math.cos(t) * ax, ny = cy + Math.sin(t) * ay;
    if (aliased) s.dabPixel(nx, ny, size, o.shape, 1, o.dither);
    else stampLine(px, py, nx, ny);
    px = nx; py = ny;
  }
}

/** Linear gradient from c0 at (x0,y0) to c1 at (x1,y1); dithered when `ditherSteps` > 0. */
export function drawGradient(s: Stroke, x0: number, y0: number, x1: number, y1: number, c0: RGBA, c1: RGBA, opacity: number, ditherSteps: number) {
  const W = s.doc.width, H = s.doc.height;
  const dx = x1 - x0, dy = y1 - y0, L2 = dx * dx + dy * dy || 1;
  const sel = s.doc.selection ?? { x: 0, y: 0, w: W, h: H };
  const col: number[] = [0, 0, 0, 0];
  for (let y = sel.y; y < sel.y + sel.h; y++) for (let x = sel.x; x < sel.x + sel.w; x++) {
    let t = ((x + 0.5 - x0) * dx + (y + 0.5 - y0) * dy) / L2;
    t = Math.max(0, Math.min(1, t));
    if (ditherSteps > 0) {
      // ordered dither between `ditherSteps + 1` bands
      const v = t * ditherSteps, lo = Math.floor(v), f = v - lo;
      t = Math.min(ditherSteps, lo + (f > bayer(x, y) ? 1 : 0)) / ditherSteps;
    }
    // interpolate premultiplied so fading to transparent keeps the colour
    const a = c0[3] + (c1[3] - c0[3]) * t;
    for (let k = 0; k < 3; k++) col[k] = a > 0 ? (c0[k] * c0[3] + (c1[k] * c1[3] - c0[k] * c0[3]) * t) / a : c0[k];
    col[3] = a;
    const i = s.index(x, y);
    if (i >= 0) s.blendAt(i, col, opacity);
  }
}

/** Shift the active layer (or the selection's pixels) by whole pixels. */
export function moveLayerPixels(s: Stroke, dx: number, dy: number) {
  s.reset();
  const doc = s.doc, W = doc.width, H = doc.height, d = s.layer.data, b = s.base;
  dx = Math.round(dx); dy = Math.round(dy);
  const sel = doc.selection;
  const r = sel ?? { x: 0, y: 0, w: W, h: H };
  // clear the source area, then paste shifted (wrapping when the doc wraps)
  const clearAndMark = (x: number, y: number) => { const i = y * W + x; d[i * 4 + 3] = 0; d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = 0; };
  // bypass selection clipping for the destination: temporarily drop it
  const saved = doc.selection;
  (s as any).sel = null;
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) { if (s.index(x, y) >= 0) clearAndMark(x, y); }
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
    let tx = x + dx, ty = y + dy;
    if (doc.wrap) { tx = mod(tx, W); ty = mod(ty, H); }
    const ti = s.index(tx, ty);
    if (ti < 0) continue;
    const si = (y * W + x) * 4, p = ti * 4;
    if (b[si + 3] === 0 && sel) continue; // keep what's underneath where the moved pixels are empty
    d[p] = b[si]; d[p + 1] = b[si + 1]; d[p + 2] = b[si + 2]; d[p + 3] = b[si + 3];
  }
  (s as any).sel = saved;
  s.markDirty();
}
