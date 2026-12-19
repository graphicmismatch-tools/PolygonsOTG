/* ======================================================================
 * Layered raster image used for texture painting.
 *
 * Layers are raw, non-premultiplied RGBA byte buffers. Everything that
 * touches pixels (brushes, fills, compositing, adjustments) is plain
 * TypeScript, so results are exact (important for pixel art), testable
 * without a browser, and cheap: only dirty rectangles are composited and
 * uploaded. The DOM / WebGL side lives in imageStore.ts.
 * ==================================================================== */

export type BlendMode = 'normal' | 'multiply' | 'screen' | 'overlay' | 'add' | 'darken' | 'lighten';
export const BLEND_MODES: BlendMode[] = ['normal', 'multiply', 'screen', 'overlay', 'add', 'darken', 'lighten'];

export type RGBA = [number, number, number, number];

export interface Rect { x: number; y: number; w: number; h: number }

export interface Layer {
  id: string;
  name: string;
  data: Uint8ClampedArray;
  opacity: number;
  blend: BlendMode;
  visible: boolean;
  /** Painting keeps existing alpha (paint only over what is already there). */
  lockAlpha: boolean;
  /** Bumped on every pixel change (used for incremental saving). */
  version: number;
}

export interface LayerMeta { id: string; name: string; opacity: number; blend: BlendMode; visible: boolean; lockAlpha: boolean }

export interface ImageDocMeta {
  id: string;
  name: string;
  width: number;
  height: number;
  pixelArt: boolean;
  active: number;
  layers: LayerMeta[];
}

let uid = 0;
export const newImageId = (p = 'img') => `${p}${Date.now().toString(36)}${(uid++).toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

export const MAX_IMAGE_SIZE = 4096;
export const MAX_LAYERS = 24;

/* ------------------------------------------------------------------ colour helpers */
export function hexToRGBA(hex: string, alpha = 255): RGBA {
  let s = hex.replace('#', '').trim();
  if (s.length === 3 || s.length === 4) s = s.split('').map((c) => c + c).join('');
  const n = parseInt(s.slice(0, 6), 16) || 0;
  const a = s.length >= 8 ? parseInt(s.slice(6, 8), 16) : alpha;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, a];
}
export function rgbaToHex(c: RGBA | number[], withAlpha = false): string {
  const h = (x: number) => Math.max(0, Math.min(255, Math.round(x))).toString(16).padStart(2, '0');
  return `#${h(c[0])}${h(c[1])}${h(c[2])}${withAlpha && c[3] !== 255 ? h(c[3]) : ''}`;
}

export function rectUnion(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.w, b.x + b.w), y1 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
export function rectClip(r: Rect, w: number, h: number): Rect | null {
  const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y);
  const x1 = Math.min(w, r.x + r.w), y1 = Math.min(h, r.y + r.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null;
}

/** Copy a rectangle out of an RGBA buffer of width `w`. */
export function copyRect(src: Uint8ClampedArray, w: number, r: Rect): Uint8ClampedArray {
  const out = new Uint8ClampedArray(r.w * r.h * 4);
  for (let y = 0; y < r.h; y++) {
    const s = ((r.y + y) * w + r.x) * 4;
    out.set(src.subarray(s, s + r.w * 4), y * r.w * 4);
  }
  return out;
}
/** Paste a rectangle into an RGBA buffer of width `w`. */
export function pasteRect(dst: Uint8ClampedArray, w: number, r: Rect, data: Uint8ClampedArray) {
  for (let y = 0; y < r.h; y++) dst.set(data.subarray(y * r.w * 4, (y + 1) * r.w * 4), ((r.y + y) * w + r.x) * 4);
}

/* ------------------------------------------------------------------ blending */
function blendChannel(mode: BlendMode, b: number, s: number): number {
  switch (mode) {
    case 'multiply': return b * s;
    case 'screen': return b + s - b * s;
    case 'overlay': return b <= 0.5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
    case 'add': return Math.min(1, b + s);
    case 'darken': return Math.min(b, s);
    case 'lighten': return Math.max(b, s);
    default: return s;
  }
}

/* ------------------------------------------------------------------ document */
export class ImageDoc {
  id: string;
  name: string;
  width: number;
  height: number;
  layers: Layer[] = [];
  active = 0;
  /** Pixel-art document: nearest filtering, pixel grid, hard pencils by default. */
  pixelArt: boolean;
  /** Bumped on any visible change. */
  version = 0;
  /** Region of the composite that needs refreshing (null = clean). */
  dirty: Rect | null = null;
  /** Bumped when size or layer structure changes (display must rebuild). */
  structureVersion = 0;
  /** Painting wraps around the edges (seamless tiles). */
  wrap = false;
  /** Rectangular selection that limits painting, or null. */
  selection: Rect | null = null;

  constructor(width: number, height: number, opts: { id?: string; name?: string; pixelArt?: boolean; fill?: RGBA | null } = {}) {
    this.width = Math.max(1, Math.min(MAX_IMAGE_SIZE, Math.round(width)));
    this.height = Math.max(1, Math.min(MAX_IMAGE_SIZE, Math.round(height)));
    this.id = opts.id ?? newImageId();
    this.name = opts.name ?? 'Texture';
    this.pixelArt = opts.pixelArt ?? (this.width <= 128 && this.height <= 128);
    const base = this.makeLayer('Base');
    if (opts.fill) fillBuffer(base.data, opts.fill);
    this.layers.push(base);
    this.markAll();
  }

  get layer(): Layer { return this.layers[Math.max(0, Math.min(this.layers.length - 1, this.active))]; }

  makeLayer(name: string, data?: Uint8ClampedArray): Layer {
    return { id: newImageId('lyr'), name, data: data ?? new Uint8ClampedArray(this.width * this.height * 4), opacity: 1, blend: 'normal', visible: true, lockAlpha: false, version: 1 };
  }

  markDirty(r: Rect | null) {
    if (!r) return;
    const c = rectClip(r, this.width, this.height);
    if (!c) return;
    this.dirty = rectUnion(this.dirty, c);
    this.version++;
  }
  markAll() { this.dirty = { x: 0, y: 0, w: this.width, h: this.height }; this.version++; }
  /** Structure changed (layers added / removed / resized). */
  restructured() { this.structureVersion++; this.markAll(); }

  takeDirty(): Rect | null { const d = this.dirty; this.dirty = null; return d; }

  /* -------------------------------------------------------------- layers */
  addLayer(name = `Layer ${this.layers.length}`, data?: Uint8ClampedArray, index = this.active + 1): Layer {
    const l = this.makeLayer(name, data);
    this.layers.splice(Math.max(0, Math.min(this.layers.length, index)), 0, l);
    this.active = this.layers.indexOf(l);
    this.restructured();
    return l;
  }

  duplicateLayer(i = this.active): Layer {
    const src = this.layers[i];
    const l = this.makeLayer(`${src.name} copy`, src.data.slice());
    Object.assign(l, { opacity: src.opacity, blend: src.blend, visible: src.visible, lockAlpha: src.lockAlpha });
    this.layers.splice(i + 1, 0, l);
    this.active = i + 1;
    this.restructured();
    return l;
  }

  removeLayer(i = this.active) {
    if (this.layers.length <= 1) { fillBuffer(this.layers[0].data, [0, 0, 0, 0]); this.layers[0].version++; this.markAll(); return; }
    this.layers.splice(i, 1);
    this.active = Math.max(0, Math.min(this.layers.length - 1, i - 1 < 0 ? 0 : i - 1));
    this.restructured();
  }

  moveLayer(i: number, dir: -1 | 1) {
    const j = i + dir;
    if (j < 0 || j >= this.layers.length) return;
    [this.layers[i], this.layers[j]] = [this.layers[j], this.layers[i]];
    if (this.active === i) this.active = j; else if (this.active === j) this.active = i;
    this.restructured();
  }

  /** Merge layer i into the one below it (respecting opacity and blend mode). */
  mergeDown(i = this.active): boolean {
    if (i <= 0) return false;
    const top = this.layers[i], bot = this.layers[i - 1];
    if (top.visible) {
      const out = new Uint8ClampedArray(this.width * this.height * 4);
      compositeLayers([{ ...bot, visible: true, opacity: 1, blend: 'normal' }, top], this.width, { x: 0, y: 0, w: this.width, h: this.height }, out);
      // keep the bottom layer's own opacity: the result is stored at full strength
      bot.data.set(out);
      bot.version++;
    }
    this.layers.splice(i, 1);
    this.active = i - 1;
    this.restructured();
    return true;
  }

  /** Flatten all visible layers into one. */
  flatten() {
    const out = new Uint8ClampedArray(this.width * this.height * 4);
    this.compositeInto({ x: 0, y: 0, w: this.width, h: this.height }, out);
    const l = this.makeLayer('Base', out);
    this.layers = [l];
    this.active = 0;
    this.restructured();
  }

  /* -------------------------------------------------------------- pixels */
  /** Composite a rectangle of the visible layers into `out` (r.w*r.h*4, non-premultiplied). */
  compositeInto(r: Rect, out: Uint8ClampedArray) { compositeLayers(this.layers, this.width, r, out); }

  composite(): Uint8ClampedArray {
    const out = new Uint8ClampedArray(this.width * this.height * 4);
    this.compositeInto({ x: 0, y: 0, w: this.width, h: this.height }, out);
    return out;
  }

  /** Read a pixel of the active layer, or of the merged image. */
  sample(x: number, y: number, merged = true): RGBA {
    x = Math.floor(x); y = Math.floor(y);
    if (this.wrap) { x = mod(x, this.width); y = mod(y, this.height); }
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return [0, 0, 0, 0];
    if (!merged) { const d = this.layer.data, i = (y * this.width + x) * 4; return [d[i], d[i + 1], d[i + 2], d[i + 3]]; }
    const out = new Uint8ClampedArray(4);
    this.compositeInto({ x, y, w: 1, h: 1 }, out);
    return [out[0], out[1], out[2], out[3]];
  }

  /** Snapshot every layer (used for undo of whole-document operations). */
  snapshot(): DocState {
    return { width: this.width, height: this.height, active: this.active, pixelArt: this.pixelArt, layers: this.layers.map((l) => ({ ...l, data: l.data.slice() })) };
  }
  restore(s: DocState) {
    this.width = s.width; this.height = s.height; this.active = s.active; this.pixelArt = s.pixelArt;
    this.layers = s.layers.map((l) => ({ ...l, data: l.data.slice(), version: l.version + 1 }));
    if (this.selection) this.selection = rectClip(this.selection, this.width, this.height);
    this.restructured();
  }

  meta(): ImageDocMeta {
    return {
      id: this.id, name: this.name, width: this.width, height: this.height, pixelArt: this.pixelArt, active: this.active,
      layers: this.layers.map((l) => ({ id: l.id, name: l.name, opacity: l.opacity, blend: l.blend, visible: l.visible, lockAlpha: l.lockAlpha })),
    };
  }

  /** Rebuild from metadata plus per-layer pixel data (missing layers become transparent). */
  static fromMeta(m: ImageDocMeta, data: (id: string) => Uint8ClampedArray | null | undefined): ImageDoc {
    const d = new ImageDoc(m.width, m.height, { id: m.id, name: m.name, pixelArt: m.pixelArt });
    d.layers = m.layers.map((lm) => {
      const px = data(lm.id);
      const ok = px && px.length === d.width * d.height * 4;
      return { ...lm, blend: BLEND_MODES.includes(lm.blend) ? lm.blend : 'normal', data: ok ? new Uint8ClampedArray(px!) : new Uint8ClampedArray(d.width * d.height * 4), version: 1 };
    });
    if (!d.layers.length) d.layers.push(d.makeLayer('Base'));
    d.active = Math.max(0, Math.min(d.layers.length - 1, m.active ?? 0));
    d.restructured();
    return d;
  }

  /** Approximate memory use in bytes. */
  get bytes() { return this.layers.length * this.width * this.height * 4; }
}

export interface DocState { width: number; height: number; active: number; pixelArt: boolean; layers: Layer[] }

export const mod = (a: number, n: number) => ((a % n) + n) % n;

export function fillBuffer(d: Uint8ClampedArray, c: RGBA) {
  for (let i = 0; i < d.length; i += 4) { d[i] = c[0]; d[i + 1] = c[1]; d[i + 2] = c[2]; d[i + 3] = c[3]; }
}

/** Composite visible layers over transparency into `out` for rectangle r. */
export function compositeLayers(layers: Layer[], width: number, r: Rect, out: Uint8ClampedArray) {
  const vis = layers.filter((l) => l.visible && l.opacity > 0);
  // fast path: a single opaque normal layer is a copy
  if (vis.length === 1 && vis[0].opacity >= 1 && vis[0].blend === 'normal') {
    const src = vis[0].data;
    for (let y = 0; y < r.h; y++) { const s = ((r.y + y) * width + r.x) * 4; out.set(src.subarray(s, s + r.w * 4), y * r.w * 4); }
    return;
  }
  out.fill(0);
  if (!vis.length) return;
  const inv = 1 / 255;
  for (let y = 0; y < r.h; y++) {
    for (let x = 0; x < r.w; x++) {
      const si = ((r.y + y) * width + (r.x + x)) * 4;
      const oi = (y * r.w + x) * 4;
      let cr = 0, cg = 0, cb = 0, ca = 0;
      for (const l of vis) {
        const d = l.data;
        const sa = d[si + 3] * inv * l.opacity;
        if (sa <= 0) continue;
        let sr = d[si] * inv, sg = d[si + 1] * inv, sb = d[si + 2] * inv;
        if (l.blend !== 'normal' && ca > 0) {
          // W3C separable blending: mix the blended colour in by backdrop alpha
          sr = (1 - ca) * sr + ca * blendChannel(l.blend, cr, sr);
          sg = (1 - ca) * sg + ca * blendChannel(l.blend, cg, sg);
          sb = (1 - ca) * sb + ca * blendChannel(l.blend, cb, sb);
        }
        const oa = sa + ca * (1 - sa);
        if (oa <= 0) continue;
        const k = ca * (1 - sa);
        cr = (sr * sa + cr * k) / oa;
        cg = (sg * sa + cg * k) / oa;
        cb = (sb * sa + cb * k) / oa;
        ca = oa;
      }
      out[oi] = cr * 255; out[oi + 1] = cg * 255; out[oi + 2] = cb * 255; out[oi + 3] = ca * 255;
    }
  }
}

/* ------------------------------------------------------------------ undo patches */
/** Pixel change of one layer inside a rectangle. */
export interface LayerPatch { layerId: string; rect: Rect; before: Uint8ClampedArray; after: Uint8ClampedArray }

export function applyPatch(doc: ImageDoc, p: LayerPatch, which: 'before' | 'after') {
  const l = doc.layers.find((x) => x.id === p.layerId);
  if (!l) return;
  pasteRect(l.data, doc.width, p.rect, which === 'before' ? p.before : p.after);
  l.version++;
  doc.markDirty(p.rect);
}
