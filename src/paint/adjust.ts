/* ======================================================================
 * Layer adjustments and whole-document transforms. Adjustments work on
 * the active layer inside the selection (or everywhere) and return an
 * undo patch; document transforms change every layer and are undone with
 * a document snapshot by the caller.
 * ==================================================================== */
import { ImageDoc, LayerPatch, RGBA, Rect, copyRect, hexToRGBA } from './imageDoc';

export type Adjustment =
  | { kind: 'invert' }
  | { kind: 'desaturate' }
  | { kind: 'hsl'; hue: number; sat: number; light: number }
  | { kind: 'brightnessContrast'; brightness: number; contrast: number }
  | { kind: 'posterize'; levels: number }
  | { kind: 'palette'; colors: string[]; dither: boolean }
  | { kind: 'outline'; color: RGBA; diagonal: boolean }
  | { kind: 'clear' }
  | { kind: 'fillColor'; color: RGBA }
  | { kind: 'alphaThreshold'; threshold: number };

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h = ((h % 360) + 360) % 360 / 360;
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  const f = (t: number) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 1 / 2 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
}

const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/** Apply an adjustment to the active layer; returns an undo patch or null. */
export function adjustLayer(doc: ImageDoc, adj: Adjustment): LayerPatch | null {
  const W = doc.width, H = doc.height, l = doc.layer, d = l.data;
  const r: Rect = doc.selection ?? { x: 0, y: 0, w: W, h: H };
  const before = copyRect(d, W, r);
  if (adj.kind === 'outline') {
    // outline around opaque pixels (pixel-art staple), read from the untouched copy
    const a = (x: number, y: number) => x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h ? before[((y - r.y) * r.w + (x - r.x)) * 4 + 3] : 0;
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
      if (a(x, y) > 0) continue;
      let near = a(x - 1, y) > 0 || a(x + 1, y) > 0 || a(x, y - 1) > 0 || a(x, y + 1) > 0;
      if (!near && adj.diagonal) near = a(x - 1, y - 1) > 0 || a(x + 1, y - 1) > 0 || a(x - 1, y + 1) > 0 || a(x + 1, y + 1) > 0;
      if (!near) continue;
      const p = (y * W + x) * 4;
      d[p] = adj.color[0]; d[p + 1] = adj.color[1]; d[p + 2] = adj.color[2]; d[p + 3] = adj.color[3];
    }
  } else {
    const pal = adj.kind === 'palette' ? adj.colors.map((c) => hexToRGBA(c)) : [];
    const levels = adj.kind === 'posterize' ? Math.max(2, Math.min(64, Math.round(adj.levels))) : 2;
    for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
      const p = (y * W + x) * 4;
      let R = d[p], G = d[p + 1], B = d[p + 2], A = d[p + 3];
      switch (adj.kind) {
        case 'invert': R = 255 - R; G = 255 - G; B = 255 - B; break;
        case 'desaturate': { const v = 0.2126 * R + 0.7152 * G + 0.0722 * B; R = G = B = v; break; }
        case 'hsl': {
          const [h, s, li] = rgbToHsl(R / 255, G / 255, B / 255);
          const ns = Math.max(0, Math.min(1, s * (1 + adj.sat)));
          const nl = adj.light >= 0 ? li + (1 - li) * adj.light : li * (1 + adj.light);
          const [a, b, c] = hslToRgb(h + adj.hue, ns, Math.max(0, Math.min(1, nl)));
          R = a * 255; G = b * 255; B = c * 255; break;
        }
        case 'brightnessContrast': {
          const k = (1 + adj.contrast) / (1 - Math.min(0.99, adj.contrast)) ;
          const f = (v: number) => (v / 255 - 0.5) * k + 0.5 + adj.brightness;
          R = f(R) * 255; G = f(G) * 255; B = f(B) * 255; break;
        }
        case 'posterize': { const q = (v: number) => Math.round((v / 255) * (levels - 1)) / (levels - 1) * 255; R = q(R); G = q(G); B = q(B); break; }
        case 'palette': {
          if (!pal.length || A === 0) break;
          // nearest (optionally ordered-dithered) palette colour
          let tr = R, tg = G, tb = B;
          if (adj.dither) { const t = (BAYER[(y & 3) * 4 + (x & 3)] + 0.5) / 16 - 0.5; tr += t * 48; tg += t * 48; tb += t * 48; }
          let best = pal[0], bd = Infinity;
          for (const c of pal) {
            // perceptual-ish weighting
            const dr = tr - c[0], dg = tg - c[1], db = tb - c[2];
            const dist = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
            if (dist < bd) { bd = dist; best = c; }
          }
          R = best[0]; G = best[1]; B = best[2]; break;
        }
        case 'clear': R = G = B = A = 0; break;
        case 'fillColor': {
          const ca = adj.color[3] / 255, ba = A / 255;
          if (l.lockAlpha) { R = adj.color[0]; G = adj.color[1]; B = adj.color[2]; break; }
          const oa = ca + ba * (1 - ca);
          if (oa > 0) { R = (adj.color[0] * ca + R * ba * (1 - ca)) / oa; G = (adj.color[1] * ca + G * ba * (1 - ca)) / oa; B = (adj.color[2] * ca + B * ba * (1 - ca)) / oa; }
          A = oa * 255; break;
        }
        case 'alphaThreshold': A = A >= adj.threshold ? 255 : 0; break;
      }
      d[p] = R; d[p + 1] = G; d[p + 2] = B; d[p + 3] = A;
    }
  }
  const after = copyRect(d, W, r);
  let same = true;
  for (let i = 0; i < before.length; i++) if (before[i] !== after[i]) { same = false; break; }
  if (same) return null;
  l.version++;
  doc.markDirty(r);
  return { layerId: l.id, rect: r, before, after };
}

/* ------------------------------------------------------------------ whole-document transforms */
export function flipDoc(doc: ImageDoc, horizontal: boolean) {
  const W = doc.width, H = doc.height;
  for (const l of doc.layers) {
    const src = l.data.slice(), d = l.data;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = horizontal ? W - 1 - x : x, sy = horizontal ? y : H - 1 - y;
      const p = (y * W + x) * 4, q = (sy * W + sx) * 4;
      d[p] = src[q]; d[p + 1] = src[q + 1]; d[p + 2] = src[q + 2]; d[p + 3] = src[q + 3];
    }
    l.version++;
  }
  doc.restructured();
}

export function rotateDoc(doc: ImageDoc, dir: 1 | -1 | 2) {
  const W = doc.width, H = doc.height;
  const nW = dir === 2 ? W : H, nH = dir === 2 ? H : W;
  for (const l of doc.layers) {
    const src = l.data, out = new Uint8ClampedArray(nW * nH * 4);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let nx: number, ny: number;
      if (dir === 1) { nx = H - 1 - y; ny = x; } else if (dir === -1) { nx = y; ny = W - 1 - x; } else { nx = W - 1 - x; ny = H - 1 - y; }
      const p = (y * W + x) * 4, q = (ny * nW + nx) * 4;
      out[q] = src[p]; out[q + 1] = src[p + 1]; out[q + 2] = src[p + 2]; out[q + 3] = src[p + 3];
    }
    l.data = out;
    l.version++;
  }
  doc.width = nW; doc.height = nH;
  doc.selection = null;
  doc.restructured();
}

/** Resample every layer to a new size. */
export function resizeDoc(doc: ImageDoc, nW: number, nH: number, smooth: boolean) {
  nW = Math.max(1, Math.round(nW)); nH = Math.max(1, Math.round(nH));
  const W = doc.width, H = doc.height;
  for (const l of doc.layers) {
    const src = l.data, out = new Uint8ClampedArray(nW * nH * 4);
    const down = smooth && (nW < W || nH < H);
    for (let y = 0; y < nH; y++) for (let x = 0; x < nW; x++) {
      const q = (y * nW + x) * 4;
      if (!smooth) {
        const sx = Math.min(W - 1, Math.floor(((x + 0.5) * W) / nW)), sy = Math.min(H - 1, Math.floor(((y + 0.5) * H) / nH));
        const p = (sy * W + sx) * 4;
        out[q] = src[p]; out[q + 1] = src[p + 1]; out[q + 2] = src[p + 2]; out[q + 3] = src[p + 3];
        continue;
      }
      if (down) {
        // box filter over the source footprint (premultiplied)
        const x0 = (x * W) / nW, x1 = ((x + 1) * W) / nW, y0 = (y * H) / nH, y1 = ((y + 1) * H) / nH;
        let r = 0, g = 0, b = 0, a = 0, n = 0;
        for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++) for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
          const p = (Math.min(H - 1, sy) * W + Math.min(W - 1, sx)) * 4, al = src[p + 3] / 255;
          r += src[p] * al; g += src[p + 1] * al; b += src[p + 2] * al; a += al; n++;
        }
        if (a > 0) { out[q] = r / a; out[q + 1] = g / a; out[q + 2] = b / a; }
        out[q + 3] = (a / Math.max(1, n)) * 255;
        continue;
      }
      // bilinear (premultiplied)
      const fx = Math.max(0, Math.min(W - 1, ((x + 0.5) * W) / nW - 0.5)), fy = Math.max(0, Math.min(H - 1, ((y + 0.5) * H) / nH - 0.5));
      const x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(W - 1, x0 + 1), y1 = Math.min(H - 1, y0 + 1), tx = fx - x0, ty = fy - y0;
      let r = 0, g = 0, b = 0, a = 0;
      const acc = (sx: number, sy: number, w: number) => { const p = (sy * W + sx) * 4, al = (src[p + 3] / 255) * w; r += src[p] * al; g += src[p + 1] * al; b += src[p + 2] * al; a += al; };
      acc(x0, y0, (1 - tx) * (1 - ty)); acc(x1, y0, tx * (1 - ty)); acc(x0, y1, (1 - tx) * ty); acc(x1, y1, tx * ty);
      if (a > 0) { out[q] = r / a; out[q + 1] = g / a; out[q + 2] = b / a; }
      out[q + 3] = a * 255;
    }
    l.data = out;
    l.version++;
  }
  doc.width = nW; doc.height = nH;
  doc.selection = null;
  doc.restructured();
}

/** Change the canvas size, keeping pixels anchored (ax, ay in 0 / 0.5 / 1). */
export function canvasSizeDoc(doc: ImageDoc, nW: number, nH: number, ax = 0.5, ay = 0.5) {
  nW = Math.max(1, Math.round(nW)); nH = Math.max(1, Math.round(nH));
  const W = doc.width, H = doc.height;
  const ox = Math.round((nW - W) * ax), oy = Math.round((nH - H) * ay);
  for (const l of doc.layers) {
    const out = new Uint8ClampedArray(nW * nH * 4);
    for (let y = 0; y < H; y++) {
      const ty = y + oy;
      if (ty < 0 || ty >= nH) continue;
      for (let x = 0; x < W; x++) {
        const tx = x + ox;
        if (tx < 0 || tx >= nW) continue;
        const p = (y * W + x) * 4, q = (ty * nW + tx) * 4;
        out[q] = l.data[p]; out[q + 1] = l.data[p + 1]; out[q + 2] = l.data[p + 2]; out[q + 3] = l.data[p + 3];
      }
    }
    l.data = out;
    l.version++;
  }
  doc.width = nW; doc.height = nH;
  doc.selection = null;
  doc.restructured();
}

/** Crop the document to a rectangle. */
export function cropDoc(doc: ImageDoc, r: Rect) {
  const W = doc.width;
  for (const l of doc.layers) { l.data = copyRect(l.data, W, r); l.version++; }
  doc.width = r.w; doc.height = r.h;
  doc.selection = null;
  doc.restructured();
}

/** Distinct colours of the merged image (up to `max`), most frequent first. */
export function extractPalette(doc: ImageDoc, max = 64): string[] {
  const px = doc.composite();
  const counts = new Map<number, number>();
  for (let i = 0; i < px.length; i += 4) {
    if (px[i + 3] < 128) continue;
    const k = (px[i] << 16) | (px[i + 1] << 8) | px[i + 2];
    counts.set(k, (counts.get(k) ?? 0) + 1);
    if (counts.size > 4096) break;
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([k]) => `#${k.toString(16).padStart(6, '0')}`);
}
