/* ======================================================================
 * Display side of paintable images: one canvas per image holding the
 * composite (shared by the 2D editor and as the 3D texture source), kept
 * up to date by copying only dirty rectangles. Also PNG encode / decode.
 * ==================================================================== */
import * as THREE from 'three';
import { ImageDoc } from './imageDoc';

interface Entry {
  doc: ImageDoc;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  texture: THREE.CanvasTexture;
  structure: number;
  pixelArt: boolean;
}

export class ImageStore {
  private entries = new Map<string, Entry>();
  /** Called after any image's display copy changed. */
  onUpdate: () => void = () => {};

  private entry(doc: ImageDoc): Entry {
    let e = this.entries.get(doc.id);
    if (e && e.doc !== doc) { e.texture.dispose(); this.entries.delete(doc.id); e = undefined; }
    if (!e) {
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d', { willReadFrequently: false })!;
      e = { doc, canvas, ctx, texture: makeTexture(canvas, doc.pixelArt), structure: -1, pixelArt: doc.pixelArt };
      this.entries.set(doc.id, e);
    }
    return e;
  }

  /** Bring the display canvas / texture in line with the document. Cheap when clean. */
  flush(doc: ImageDoc): boolean {
    const e = this.entry(doc);
    let changed = false;
    if (e.structure !== doc.structureVersion || e.canvas.width !== doc.width || e.canvas.height !== doc.height || e.pixelArt !== doc.pixelArt) {
      const resized = e.canvas.width !== doc.width || e.canvas.height !== doc.height;
      e.canvas.width = doc.width;
      e.canvas.height = doc.height;
      e.structure = doc.structureVersion;
      if (resized || e.pixelArt !== doc.pixelArt) {
        // a texture's size / filtering can't change after upload: make a new one
        e.texture.dispose();
        e.texture = makeTexture(e.canvas, doc.pixelArt);
        e.pixelArt = doc.pixelArt;
      }
      doc.markAll();
    }
    const r = doc.takeDirty();
    if (r) {
      const img = new ImageData(r.w, r.h);
      doc.compositeInto(r, img.data);
      e.ctx.putImageData(img, r.x, r.y);
      e.texture.needsUpdate = true;
      changed = true;
    }
    return changed;
  }

  flushAll(docs: Iterable<ImageDoc>) {
    let any = false;
    for (const d of docs) if (this.flush(d)) any = true;
    if (any) this.onUpdate();
  }

  canvas(doc: ImageDoc): HTMLCanvasElement { this.flush(doc); return this.entry(doc).canvas; }
  texture(doc: ImageDoc): THREE.Texture { this.flush(doc); return this.entry(doc).texture; }

  /** Drop GPU resources of images that no longer exist. */
  prune(alive: Set<string>) {
    for (const [id, e] of this.entries) if (!alive.has(id)) { e.texture.dispose(); this.entries.delete(id); }
  }
}

function makeTexture(canvas: HTMLCanvasElement, pixelArt: boolean): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(canvas);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = pixelArt ? THREE.NearestFilter : THREE.LinearFilter;
  t.minFilter = pixelArt ? THREE.NearestMipmapLinearFilter : THREE.LinearMipmapLinearFilter;
  t.anisotropy = 4;
  return t;
}

/* ------------------------------------------------------------------ PNG encode / decode */
export function rgbaToCanvas(data: Uint8ClampedArray, w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const img = new ImageData(w, h);
  img.data.set(data);
  c.getContext('2d')!.putImageData(img, 0, 0);
  return c;
}

export function encodePNG(data: Uint8ClampedArray, w: number, h: number): string {
  return rgbaToCanvas(data, w, h).toDataURL('image/png');
}

export async function encodePNGBlob(data: Uint8ClampedArray, w: number, h: number): Promise<Blob> {
  const c = rgbaToCanvas(data, w, h);
  return await new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('PNG encoding failed'))), 'image/png'));
}

/** Decode an image URL (data URL or object URL) to RGBA pixels. */
export function decodeImage(url: string, maxSize = 4096): Promise<{ data: Uint8ClampedArray; width: number; height: number }> {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => {
      let w = im.naturalWidth, h = im.naturalHeight;
      const k = Math.min(1, maxSize / Math.max(w, h));
      w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true })!;
      ctx.imageSmoothingEnabled = k < 1;
      ctx.drawImage(im, 0, 0, w, h);
      res({ data: ctx.getImageData(0, 0, w, h).data, width: w, height: h });
    };
    im.onerror = () => rej(new Error('Could not decode image'));
    im.src = url;
  });
}
