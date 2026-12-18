/* ======================================================================
 * Texture painting controller: tool settings shared by the 2D image view
 * and the 3D view, strokes on the model, undo commits and helpers for
 * creating / converting textures.
 * ==================================================================== */
import * as THREE from 'three';
import type { App } from '../app';
import { SceneObject } from '../core/scene';
import { Mesh } from '../core/mesh';
import { ImageDoc, LayerPatch, RGBA, DocState, applyPatch, hexToRGBA, rgbaToHex } from '../paint/imageDoc';
import { PaintTool, ToolOpts, Stroke, defaultToolOpts } from '../paint/brush';
import { PaintTris, buildPaintTris, dab3D, fillFace3D, hasUVs } from '../paint/paint3d';
import { ImageStore, decodeImage } from '../paint/imageStore';
import { PInfo, ToolHandler } from '../input';
import { V3 } from '../core/vec';
import * as uvOps from '../core/uv';

export type PaintLayout = 'split' | '2d' | '3d';

export interface PaintSettings {
  tool: PaintTool;
  opts: Record<PaintTool, ToolOpts>;
  primary: string;
  primaryAlpha: number;
  secondary: string;
  secondaryAlpha: number;
  mirrorX: boolean;
  mirrorY: boolean;
  layout: PaintLayout;
  pixelGrid: boolean;
  uvOverlay: boolean;
  tilePreview: boolean;
  /** Gradient fades to transparent instead of the secondary colour. */
  gradientToTransparent: boolean;
  /** Tile grid every N pixels (0 = off). */
  tileGrid: number;
}

export const PAINT_TOOLS: { tool: PaintTool; label: string; icon: string; key?: string; in3d: boolean }[] = [
  { tool: 'brush', label: 'Brush', icon: 'pBrush', key: 'B', in3d: true },
  { tool: 'pencil', label: 'Pixel pencil', icon: 'pPencil', key: 'P', in3d: true },
  { tool: 'eraser', label: 'Eraser', icon: 'pEraser', key: 'E', in3d: true },
  { tool: 'fill', label: 'Fill bucket (3D: fill a face)', icon: 'pFill', key: 'G', in3d: true },
  { tool: 'picker', label: 'Colour picker', icon: 'pPicker', key: 'I', in3d: true },
  { tool: 'smudge', label: 'Smudge', icon: 'pSmudge', key: 'S', in3d: false },
  { tool: 'blur', label: 'Blur', icon: 'pBlur', in3d: false },
  { tool: 'line', label: 'Line', icon: 'pLine', key: 'L', in3d: false },
  { tool: 'rect', label: 'Rectangle', icon: 'pRect', key: 'U', in3d: false },
  { tool: 'ellipse', label: 'Ellipse', icon: 'pEllipse', key: 'O', in3d: false },
  { tool: 'gradient', label: 'Gradient', icon: 'pGradient', key: 'D', in3d: false },
  { tool: 'select', label: 'Rectangle select', icon: 'pSelect', key: 'M', in3d: false },
  { tool: 'move', label: 'Move pixels', icon: 'pMove', key: 'V', in3d: false },
];

const KEY = 'polygons-otg-paint';

function defaults(): PaintSettings {
  const base = defaultToolOpts();
  const o = (x: Partial<ToolOpts>) => ({ ...base, ...x });
  return {
    tool: 'brush',
    opts: {
      brush: o({ size: 16, hardness: 0.5, flow: 0.6 }),
      pencil: o({ size: 1, hardness: 1, pressureSize: false, shape: 'square' }),
      eraser: o({ size: 16, hardness: 0.7, pressureSize: false }),
      smudge: o({ size: 24, opacity: 0.6, hardness: 0.3 }),
      blur: o({ size: 24, opacity: 0.6, hardness: 0.3 }),
      fill: o({ tolerance: 24 }),
      picker: o({}),
      line: o({ size: 1, hardness: 1 }),
      rect: o({ size: 1, hardness: 1 }),
      ellipse: o({ size: 1, hardness: 1 }),
      gradient: o({ dither: 1 }),
      select: o({}),
      move: o({}),
    },
    primary: '#2b2b33', primaryAlpha: 255,
    secondary: '#f2f2f2', secondaryAlpha: 255,
    mirrorX: false, mirrorY: false,
    layout: 'split', pixelGrid: true, uvOverlay: true, tilePreview: false, gradientToTransparent: false, tileGrid: 0,
  };
}

export function loadPaintSettings(): PaintSettings {
  const d = defaults();
  try {
    const j = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (j && typeof j === 'object') {
      const opts = { ...d.opts };
      for (const t of Object.keys(opts) as PaintTool[]) opts[t] = { ...opts[t], ...(j.opts?.[t] ?? {}) };
      return { ...d, ...j, opts, tool: PAINT_TOOLS.some((x) => x.tool === j.tool) ? j.tool : d.tool };
    }
  } catch { /* ignore */ }
  return d;
}

export class Painter {
  settings: PaintSettings = loadPaintSettings();
  store = new ImageStore();
  /** Screen-space brush cursor in the 3D view. */
  cursor3d: { x: number; y: number; r: number } | null = null;
  private trisCache: { mesh: Mesh; version: number; uvId: number; tris: PaintTris; faceK: Float32Array } | null = null;
  private saveTimer = 0;

  constructor(private app: App) {}

  saveSettings() {
    clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => { try { localStorage.setItem(KEY, JSON.stringify(this.settings)); } catch { /* ignore */ } }, 300);
  }

  get opts(): ToolOpts { return this.settings.opts[this.settings.tool]; }

  /** The image being painted (the active object's). */
  doc(): ImageDoc | null { return this.app.scene.imageOf(this.app.active); }

  color(which: 'primary' | 'secondary' = 'primary'): RGBA {
    const s = this.settings;
    return which === 'primary' ? hexToRGBA(s.primary, s.primaryAlpha) : hexToRGBA(s.secondary, s.secondaryAlpha);
  }

  setColor(c: RGBA, which: 'primary' | 'secondary' = 'primary') {
    if (which === 'primary') { this.settings.primary = rgbaToHex(c); this.settings.primaryAlpha = c[3]; }
    else { this.settings.secondary = rgbaToHex(c); this.settings.secondaryAlpha = c[3]; }
    this.saveSettings();
    this.app.emit('paint');
  }

  swapColors() {
    const s = this.settings;
    [s.primary, s.secondary] = [s.secondary, s.primary];
    [s.primaryAlpha, s.secondaryAlpha] = [s.secondaryAlpha, s.primaryAlpha];
    this.saveSettings();
    this.app.emit('paint');
  }

  setTool(t: PaintTool) { this.settings.tool = t; this.saveSettings(); this.app.emit('paint'); this.app.emit('mode'); }

  /* -------------------------------------------------------------- undo */
  commit(doc: ImageDoc, patch: LayerPatch | null, label: string) {
    if (!patch) { this.app.paintChanged(); return; }
    this.app.history.pushCustom({
      label, bytes: patch.before.length * 2,
      undo: () => { applyPatch(doc, patch, 'before'); this.app.paintChanged(); },
      redo: () => { applyPatch(doc, patch, 'after'); this.app.paintChanged(); },
    });
    this.app.paintChanged();
  }

  /** Run a whole-document operation with snapshot undo. */
  docOp(label: string, fn: (doc: ImageDoc) => boolean | void): boolean {
    const doc = this.doc();
    if (!doc) { this.app.status('No texture to edit'); return false; }
    const before = doc.snapshot();
    if (fn(doc) === false) { this.app.paintChanged(); return false; }
    const after = doc.snapshot();
    this.pushDocState(doc, label, before, after);
    return true;
  }

  pushDocState(doc: ImageDoc, label: string, before: DocState, after: DocState) {
    const bytes = before.layers.length * before.width * before.height * 4 + after.layers.length * after.width * after.height * 4;
    this.app.history.pushCustom({
      label, bytes,
      undo: () => { doc.restore(before); this.app.paintChanged(true); },
      redo: () => { doc.restore(after); this.app.paintChanged(true); },
    });
    this.app.paintChanged(true);
  }

  /* -------------------------------------------------------------- textures */
  /** Create a new paintable texture for the active object. */
  createTexture(o: SceneObject, w: number, h: number, opts: { pixelArt: boolean; fill: RGBA | null; name?: string; data?: Uint8ClampedArray }) {
    const app = this.app;
    app.record('New texture');
    const doc = new ImageDoc(w, h, { pixelArt: opts.pixelArt, fill: opts.fill, name: opts.name ?? `${o.name} texture` });
    if (opts.data && opts.data.length === doc.width * doc.height * 4) { doc.layer.data.set(opts.data); doc.layer.version++; doc.markAll(); }
    app.scene.images.set(doc.id, doc);
    o.material.image = doc.id;
    if (!hasUVs(o.mesh) && o.mesh.faces.length) {
      // painting needs UVs: give the mesh a smart projection
      uvOps.smartProject(o.mesh);
      o.mesh.uvChanged();
      app.status('The mesh had no UVs: applied Smart UV Project', 4000);
    }
    app.vp.settings.checker = false;
    app.changed();
    app.paintChanged(true);
    return doc;
  }

  /** Turn the object's plain image texture into a paintable one (keeps the pixels). */
  async convertTexture(o: SceneObject): Promise<ImageDoc | null> {
    const url = o.material.texture;
    if (!url) return null;
    const img = await decodeImage(url);
    const doc = this.createTexture(o, img.width, img.height, { pixelArt: img.width <= 128 && img.height <= 128, fill: null, data: img.data });
    o.material.texture = null;
    this.app.changed();
    return doc;
  }

  /* -------------------------------------------------------------- 3D painting */
  private paintMesh(o: SceneObject): Mesh {
    const v = this.app.vp.view(o.id);
    return v?.evalMesh ?? o.mesh;
  }

  private tris(o: SceneObject) {
    const m = this.paintMesh(o);
    const c = this.trisCache;
    if (c && c.mesh === m && c.version === m.version && c.uvId === m.uvId) return c;
    const tris = buildPaintTris(m);
    // texel density per face: sqrt(UV area / surface area)
    const ua = new Float64Array(m.faces.length), wa = new Float64Array(m.faces.length);
    for (let t = 0; t < tris.n; t++) {
      const P = tris.P, U = tris.UV, o9 = t * 9, o6 = t * 6;
      const e1 = [P[o9 + 3] - P[o9], P[o9 + 4] - P[o9 + 1], P[o9 + 5] - P[o9 + 2]], e2 = [P[o9 + 6] - P[o9], P[o9 + 7] - P[o9 + 1], P[o9 + 8] - P[o9 + 2]];
      const cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0];
      wa[tris.face[t]] += Math.hypot(cx, cy, cz) / 2;
      ua[tris.face[t]] += Math.abs((U[o6 + 2] - U[o6]) * (U[o6 + 5] - U[o6 + 1]) - (U[o6 + 4] - U[o6]) * (U[o6 + 3] - U[o6 + 1])) / 2;
    }
    const faceK = new Float32Array(m.faces.length);
    for (let f = 0; f < faceK.length; f++) faceK[f] = wa[f] > 1e-12 ? Math.sqrt(ua[f] / wa[f]) : 0;
    this.trisCache = { mesh: m, version: m.version, uvId: m.uvId, tris, faceK };
    return this.trisCache;
  }

  /** Brush radius in object units at a face (brush size is measured in texels). */
  private localRadius(o: SceneObject, doc: ImageDoc, face: number, sizePx: number) {
    const c = this.tris(o);
    let k = c.faceK[face] ?? 0;
    if (!(k > 0)) { let s = 0, n = 0; for (const x of c.faceK) if (x > 0) { s += x; n++; } k = n ? s / n : 1; }
    const texelsPerUnit = k * Math.sqrt(doc.width * doc.height);
    return Math.max(1e-5, (sizePx / 2) / Math.max(1e-9, texelsPerUnit));
  }

  private screenRadius(o: SceneObject, world: THREE.Vector3, localR: number) {
    const vp = this.app.vp;
    const s = (Math.abs(o.scale[0]) + Math.abs(o.scale[1]) + Math.abs(o.scale[2])) / 3;
    const right = new THREE.Vector3().setFromMatrixColumn(vp.cam.camera.matrixWorld, 0);
    const a = vp.project(world), b = vp.project(world.clone().addScaledVector(right, localR * s));
    return Math.hypot(b.x - a.x, b.y - a.y);
  }

  /** Update the hover cursor in the 3D view. */
  hover3D(x: number, y: number) {
    const o = this.app.active, doc = this.doc();
    const t = this.settings.tool;
    if (!o || !doc || x < 0 || !(t === 'brush' || t === 'pencil' || t === 'eraser')) { this.cursor3d = null; return; }
    const hit = this.app.vp.pickDisplay(o, x, y);
    if (!hit) { this.cursor3d = null; return; }
    const r = this.localRadius(o, doc, hit.face, this.opts.size);
    this.cursor3d = { x, y, r: this.screenRadius(o, hit.point, r) };
  }

  private viewInfo(o: SceneObject): { camPos: V3 | null; viewDir: V3 | null } {
    const vp = this.app.vp;
    vp.cam.update();
    const inv = vp.objectMatrix(o).invert();
    if (vp.cam.ortho) {
      const d = new THREE.Vector3().setFromMatrixColumn(vp.cam.camera.matrixWorld, 2).negate().transformDirection(inv);
      return { camPos: null, viewDir: [d.x, d.y, d.z] };
    }
    const p = vp.cam.camera.position.clone().applyMatrix4(inv);
    return { camPos: [p.x, p.y, p.z], viewDir: null };
  }

  /** Pointer down in the 3D view in paint mode. */
  begin3D(x: number, y: number, p: PInfo): ToolHandler | null {
    const app = this.app;
    const o = app.active;
    if (!o) return null;
    const doc = this.doc();
    const hit = app.vp.pickDisplay(o, x, y);
    if (!doc) { if (hit || p.type !== 'touch') app.status('Create a texture first: Texture menu → New texture'); return null; }
    const tool = this.settings.tool;
    const info = PAINT_TOOLS.find((t) => t.tool === tool)!;
    if (!info.in3d) { if (hit || p.type !== 'touch') app.status(`${info.label} works in the 2D image view`); return null; }
    if (!hit && p.type === 'touch') return null;
    const o2 = this.opts;

    if (tool === 'picker') {
      const pick = (sx: number, sy: number) => {
        const h = app.vp.pickDisplay(o, sx, sy);
        if (!h?.uv) return;
        const u = h.uv.x - Math.floor(h.uv.x), v = h.uv.y - Math.floor(h.uv.y);
        const c = doc.sample(u * doc.width, (1 - v) * doc.height, o2.sampleMerged);
        if (c[3] > 0) this.setColor(c);
      };
      pick(x, y);
      return { move: (mx, my) => pick(mx, my), end: () => {}, cancel: () => {} };
    }

    if (tool === 'fill') {
      let moved = false;
      return {
        move: (mx, my) => { if (Math.hypot(mx - x, my - y) > 8) moved = true; },
        end: () => {
          if (moved || !hit) return;
          const c = this.tris(o);
          const s = new Stroke(doc, { mode: 'paint', color: this.color(), opacity: o2.opacity });
          fillFace3D(s, c.tris, hit.face, doc.pixelArt ? o2.dither : 1);
          this.commit(doc, s.finish(), 'Fill face');
        },
        cancel: () => {},
      };
    }

    // brush / pencil / eraser
    const aliased = tool === 'pencil' || (tool === 'eraser' && doc.pixelArt);
    const stroke = new Stroke(doc, { mode: tool === 'eraser' ? 'erase' : 'paint', color: this.color(), opacity: o2.opacity });
    const view = this.viewInfo(o);
    const symX = this.settings.mirrorX;
    let last: { x: number; y: number; p: number } | null = null;
    let lastR = 12;
    const dabAt = (sx: number, sy: number, pressure: number) => {
      const h = app.vp.pickDisplay(o, sx, sy);
      if (!h) return;
      const size = o2.size * (o2.pressureSize && tool !== 'pencil' ? Math.max(0.08, pressure) : 1);
      const r = this.localRadius(o, doc, h.face, size);
      lastR = this.screenRadius(o, h.point, r);
      const c = this.tris(o);
      const opt = { hardness: aliased ? 1 : o2.hardness, flow: aliased ? 1 : o2.flow, cap: o2.pressureOpacity ? Math.max(0.02, pressure) : 1, aliased, dither: tool === 'pencil' ? o2.dither : 1, ...view };
      const ctr: V3 = [h.local.x, h.local.y, h.local.z];
      dab3D(stroke, c.tris, ctr, r, opt);
      if (symX) {
        const mv = view.camPos ? { ...opt, camPos: [-view.camPos[0], view.camPos[1], view.camPos[2]] as V3 } : { ...opt, viewDir: [-view.viewDir![0], view.viewDir![1], view.viewDir![2]] as V3 };
        dab3D(stroke, c.tris, [-ctr[0], ctr[1], ctr[2]], r, mv);
      }
    };
    const addPoint = (sx: number, sy: number, pressure: number) => {
      if (!last) { dabAt(sx, sy, pressure); last = { x: sx, y: sy, p: pressure }; }
      else {
        const d = Math.hypot(sx - last.x, sy - last.y);
        const step = Math.max(1.5, (aliased ? 0.5 : o2.spacing) * lastR * 2);
        if (d < step) return;
        const n = Math.min(24, Math.floor(d / step));
        for (let i = 1; i <= n; i++) {
          const k = (i * step) / d;
          dabAt(last.x + (sx - last.x) * k, last.y + (sy - last.y) * k, last.p + (pressure - last.p) * k);
        }
        const k = (n * step) / d;
        last = { x: last.x + (sx - last.x) * k, y: last.y + (sy - last.y) * k, p: last.p + (pressure - last.p) * k };
      }
      stroke.markDirty();
      app.paintChanged();
    };
    addPoint(x, y, p.pressure);
    return {
      move: (mx, my, mp) => { addPoint(mx, my, mp.pressure); this.cursor3d = { x: mx, y: my, r: lastR }; },
      end: () => { this.commit(doc, stroke.finish(), tool === 'eraser' ? 'Erase' : 'Paint'); },
      cancel: () => { stroke.cancel(); app.paintChanged(); },
    };
  }
}
