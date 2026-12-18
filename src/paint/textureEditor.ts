/* ======================================================================
 * 2D texture / image editor view. Shares tools and colours with 3D
 * painting (App.painter). One finger / pen / mouse paints, two fingers
 * pan and pinch-zoom (the stroke started by the first finger is undone),
 * two-finger tap undoes. With palm rejection on, fingers only navigate.
 * ==================================================================== */
import type { App } from '../app';
import { Gestures, PInfo, ToolHandler } from '../input';
import { ImageDoc, RGBA, rectClip } from './imageDoc';
import { FreehandStroke, Stroke, drawShape, drawGradient, floodFill, moveLayerPixels, ShapeKind } from './brush';

export class TextureEditor {
  ctx: CanvasRenderingContext2D;
  view = { ox: 0, oy: 0, zoom: 1 };
  gestures: Gestures;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private needs = true;
  private fittedFor = '';
  private hover: { x: number; y: number } | null = null;
  private checker: CanvasPattern | null = null;
  private uvPath: { key: string; path: Path2D } | null = null;
  /** Live shape / gradient preview line (screen coordinates). */
  private guide: { x0: number; y0: number; x1: number; y1: number } | null = null;
  colors = { bg: '#1f2024', paper: '#2c2d33', grid: 'rgba(255,255,255,0.14)', uv: 'rgba(255,214,120,0.75)' };
  /** Called when the picker changes the colour (UI refresh). */
  onPick: () => void = () => {};

  constructor(private canvas: HTMLCanvasElement, private container: HTMLElement, private app: App) {
    this.ctx = canvas.getContext('2d')!;
    this.gestures = new Gestures(container, {
      beginTool: (x, y, p) => this.beginTool(x, y, p),
      beginBox: () => null,
      tap: () => {},
      hover: (x, y, p) => { this.hover = p && x >= 0 ? { x, y } : null; this.redraw(); },
      orbit: (dx, dy) => this.pan(dx, dy),
      pan: (dx, dy) => this.pan(dx, dy),
      zoom: (f, x, y) => this.zoom(f, x, y),
      undo: () => app.undo(),
      redo: () => app.redo(),
      touchDragOrbits: () => true,
    });
    this.gestures.settings = app.gestures.settings;
    const loop = () => { requestAnimationFrame(loop); if (this.needs) { this.needs = false; this.draw(); } };
    loop();
  }

  redraw() { this.needs = true; }

  resize() {
    const r = this.container.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = Math.max(1, r.width); this.height = Math.max(1, r.height);
    this.canvas.width = Math.round(this.width * this.dpr);
    this.canvas.height = Math.round(this.height * this.dpr);
    this.canvas.style.width = `${this.width}px`;
    this.canvas.style.height = `${this.height}px`;
    const d = this.app.painter.doc();
    if (d && this.fittedFor !== `${d.id}:${d.width}x${d.height}`) this.fit();
    this.redraw();
  }

  private get doc(): ImageDoc | null { return this.app.mode === 'paint' ? this.app.painter.doc() : null; }

  fit() {
    const d = this.doc;
    if (!d || this.width < 40 || this.height < 40) return;
    let z = Math.min((this.width - 24) / d.width, (this.height - 24) / d.height);
    if (z >= 1 && d.pixelArt) z = Math.floor(z);
    this.view.zoom = Math.max(0.02, z);
    this.view.ox = (this.width - d.width * this.view.zoom) / 2;
    this.view.oy = (this.height - d.height * this.view.zoom) / 2;
    this.fittedFor = `${d.id}:${d.width}x${d.height}`;
    this.redraw();
  }

  /** Zoom to 1 image pixel = 1 screen pixel (CSS), centred. */
  actualSize() {
    const d = this.doc;
    if (!d) return;
    this.view.zoom = 1;
    this.view.ox = Math.round((this.width - d.width) / 2);
    this.view.oy = Math.round((this.height - d.height) / 2);
    this.redraw();
  }

  private pan(dx: number, dy: number) { this.view.ox += dx; this.view.oy += dy; this.redraw(); }
  private zoom(f: number, x: number, y: number) {
    if (x < 0) { x = this.width / 2; y = this.height / 2; }
    const nz = Math.min(256, Math.max(0.02, this.view.zoom / f));
    const k = nz / this.view.zoom;
    this.view.ox = x - (x - this.view.ox) * k;
    this.view.oy = y - (y - this.view.oy) * k;
    this.view.zoom = nz;
    this.redraw();
  }

  private toImage(x: number, y: number) { return { x: (x - this.view.ox) / this.view.zoom, y: (y - this.view.oy) / this.view.zoom }; }

  /* -------------------------------------------------------------- input */
  private beginTool(x: number, y: number, p: PInfo): ToolHandler | null {
    const doc = this.doc;
    if (!doc) return null;
    const app = this.app, painter = app.painter, s = painter.settings, tool = s.tool, o = painter.opts;
    const start = this.toImage(x, y);
    const done = (label: string, patch: ReturnType<Stroke['finish']>) => { app.stroking = false; painter.commit(doc, patch, label); this.redraw(); };
    const live = () => { app.paintChanged(false, false); this.redraw(); };
    app.stroking = true;

    if (tool === 'brush' || tool === 'pencil' || tool === 'eraser' || tool === 'smudge' || tool === 'blur') {
      const fs = new FreehandStroke(doc, tool, o, tool === 'eraser' ? [0, 0, 0, 255] : painter.color());
      fs.mirrorX = s.mirrorX; fs.mirrorY = s.mirrorY;
      fs.add({ ...start, p: p.pressure });
      live();
      const label = { brush: 'Paint', pencil: 'Pencil', eraser: 'Erase', smudge: 'Smudge', blur: 'Blur' }[tool];
      return {
        move: (mx, my, mp) => { const q = this.toImage(mx, my); fs.add({ ...q, p: mp.pressure }); this.hover = { x: mx, y: my }; live(); },
        end: () => done(label, fs.finish()),
        cancel: () => { app.stroking = false; fs.cancel(); live(); },
      };
    }

    if (tool === 'picker') {
      const pick = (q: { x: number; y: number }) => { const c = doc.sample(q.x, q.y, o.sampleMerged); if (c[3] > 0) { painter.setColor(c); this.onPick(); } };
      pick(start);
      return { move: (mx, my) => pick(this.toImage(mx, my)), end: () => { app.stroking = false; }, cancel: () => { app.stroking = false; } };
    }

    if (tool === 'fill') {
      let moved = false;
      return {
        move: (mx, my) => { if (Math.hypot(mx - x, my - y) > 8) moved = true; },
        end: () => { if (moved) { app.stroking = false; return; } done('Fill', floodFill(doc, start.x, start.y, painter.color(), o)); },
        cancel: () => { app.stroking = false; },
      };
    }

    if (tool === 'line' || tool === 'rect' || tool === 'ellipse' || tool === 'gradient') {
      const st = new Stroke(doc, { mode: 'paint', color: painter.color(), opacity: o.opacity });
      const aliased = doc.pixelArt;
      let moved = false;
      const draw = (mx: number, my: number, mp: PInfo) => {
        let q = this.toImage(mx, my);
        let a = start;
        if (aliased && tool !== 'gradient') { a = { x: Math.floor(start.x) + 0.5, y: Math.floor(start.y) + 0.5 }; q = { x: Math.floor(q.x) + 0.5, y: Math.floor(q.y) + 0.5 }; }
        if (mp.shift) {
          const dx = q.x - a.x, dy = q.y - a.y;
          if (tool === 'rect' || tool === 'ellipse') { const m = Math.max(Math.abs(dx), Math.abs(dy)); q = { x: a.x + Math.sign(dx || 1) * m, y: a.y + Math.sign(dy || 1) * m }; }
          else { const ang = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4), l = Math.hypot(dx, dy); q = { x: a.x + Math.cos(ang) * l, y: a.y + Math.sin(ang) * l }; }
        }
        st.reset();
        if (tool === 'gradient') {
          const c1: RGBA = s.gradientToTransparent ? [...painter.color().slice(0, 3), 0] as RGBA : painter.color('secondary');
          drawGradient(st, a.x, a.y, q.x, q.y, painter.color(), c1, o.opacity, doc.pixelArt && o.dither < 1 ? 0 : doc.pixelArt ? 4 : 0);
        } else drawShape(st, tool as ShapeKind, a.x, a.y, q.x, q.y, o, aliased);
        st.markDirty();
        this.guide = { x0: this.view.ox + a.x * this.view.zoom, y0: this.view.oy + a.y * this.view.zoom, x1: mx, y1: my };
        live();
      };
      if (tool !== 'gradient') draw(x, y, p);
      return {
        move: (mx, my, mp) => { if (Math.hypot(mx - x, my - y) > 2) moved = true; draw(mx, my, mp); },
        end: () => { this.guide = null; if (!moved && tool === 'gradient') { st.cancel(); app.stroking = false; live(); return; } done(tool === 'gradient' ? 'Gradient' : tool[0].toUpperCase() + tool.slice(1), st.finish()); },
        cancel: () => { this.guide = null; app.stroking = false; st.cancel(); live(); },
      };
    }

    if (tool === 'select') {
      const sx = Math.floor(Math.max(0, Math.min(doc.width, start.x))), sy = Math.floor(Math.max(0, Math.min(doc.height, start.y)));
      const prev = doc.selection;
      let moved = false;
      const set = (mx: number, my: number) => {
        const q = this.toImage(mx, my);
        const ex = Math.round(q.x), ey = Math.round(q.y);
        const r = { x: Math.min(sx, ex), y: Math.min(sy, ey), w: Math.abs(ex - sx) || 1, h: Math.abs(ey - sy) || 1 };
        doc.selection = rectClip(r, doc.width, doc.height);
        this.redraw();
      };
      return {
        move: (mx, my) => { if (Math.hypot(mx - x, my - y) > 4) moved = true; if (moved) set(mx, my); },
        end: () => { app.stroking = false; if (!moved) doc.selection = null; this.redraw(); app.emit('paint'); },
        cancel: () => { app.stroking = false; doc.selection = prev; this.redraw(); },
      };
    }

    if (tool === 'move') {
      const st = new Stroke(doc, { mode: 'direct' });
      const sel0 = doc.selection ? { ...doc.selection } : null;
      let dx = 0, dy = 0;
      return {
        move: (mx, my) => {
          const q = this.toImage(mx, my);
          dx = Math.round(q.x - start.x); dy = Math.round(q.y - start.y);
          moveLayerPixels(st, dx, dy);
          if (sel0) doc.selection = rectClip({ ...sel0, x: sel0.x + dx, y: sel0.y + dy }, doc.width, doc.height);
          live();
        },
        end: () => {
          if (sel0) doc.selection = rectClip({ ...sel0, x: sel0.x + dx, y: sel0.y + dy }, doc.width, doc.height);
          done('Move pixels', st.finish());
        },
        cancel: () => { app.stroking = false; st.cancel(); doc.selection = sel0; live(); },
      };
    }
    app.stroking = false;
    return null;
  }

  /* -------------------------------------------------------------- drawing */
  private checkerPattern(): CanvasPattern | null {
    if (this.checker) return this.checker;
    const c = document.createElement('canvas');
    c.width = c.height = 16;
    const g = c.getContext('2d')!;
    g.fillStyle = '#9a9aa2'; g.fillRect(0, 0, 16, 16);
    g.fillStyle = '#c8c8cf'; g.fillRect(0, 0, 8, 8); g.fillRect(8, 8, 8, 8);
    this.checker = this.ctx.createPattern(c, 'repeat');
    return this.checker;
  }

  private uvOverlay(doc: ImageDoc): Path2D | null {
    const o = this.app.active;
    if (!o) return null;
    const m = this.app.vp.view(o.id)?.evalMesh ?? o.mesh;
    const key = `${o.id}|${m.version}|${m.uvId}|${m.topoId}|${doc.width}x${doc.height}|${m.faces.length}`;
    if (this.uvPath?.key === key) return this.uvPath.path;
    const path = new Path2D();
    const W = doc.width, H = doc.height;
    const limit = Math.min(m.faces.length, 60000);
    for (let i = 0; i < limit; i++) {
      const f = m.faces[i];
      f.uv.forEach((u, k) => { const x = u[0] * W, y = (1 - u[1]) * H; if (k === 0) path.moveTo(x, y); else path.lineTo(x, y); });
      path.closePath();
    }
    this.uvPath = { key, path };
    return path;
  }

  draw() {
    const ctx = this.ctx, dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = this.colors.bg;
    ctx.fillRect(0, 0, this.width, this.height);
    const doc = this.doc;
    if (!doc) {
      ctx.fillStyle = 'rgba(200,200,210,0.6)';
      ctx.font = '13px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(this.app.active ? 'No texture yet — Texture menu → New texture' : 'Select an object', this.width / 2, this.height / 2);
      return;
    }
    if (this.fittedFor !== `${doc.id}:${doc.width}x${doc.height}`) this.fit();
    const s = this.app.painter.settings;
    const { ox, oy, zoom } = this.view;
    const W = doc.width, H = doc.height;
    const img = this.app.painter.store.canvas(doc);
    const tiles = s.tilePreview ? [-1, 0, 1] : [0];
    // transparency checker under the image (screen-aligned)
    const pat = this.checkerPattern();
    if (pat) {
      ctx.fillStyle = pat;
      for (const ty of tiles) for (const tx of tiles) ctx.fillRect(ox + tx * W * zoom, oy + ty * H * zoom, W * zoom, H * zoom);
    }
    ctx.imageSmoothingEnabled = zoom < 1 && !doc.pixelArt;
    for (const ty of tiles) for (const tx of tiles) {
      ctx.globalAlpha = tx || ty ? 0.75 : 1;
      ctx.drawImage(img, ox + tx * W * zoom, oy + ty * H * zoom, W * zoom, H * zoom);
    }
    ctx.globalAlpha = 1;
    // pixel grid
    const x0 = Math.max(0, Math.floor(-ox / zoom)), x1 = Math.min(W, Math.ceil((this.width - ox) / zoom));
    const y0 = Math.max(0, Math.floor(-oy / zoom)), y1 = Math.min(H, Math.ceil((this.height - oy) / zoom));
    if (s.pixelGrid && zoom >= 8) {
      ctx.strokeStyle = this.colors.grid;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = x0; x <= x1; x++) { const sx = Math.round(ox + x * zoom) + 0.5; ctx.moveTo(sx, oy + y0 * zoom); ctx.lineTo(sx, oy + y1 * zoom); }
      for (let y = y0; y <= y1; y++) { const sy = Math.round(oy + y * zoom) + 0.5; ctx.moveTo(ox + x0 * zoom, sy); ctx.lineTo(ox + x1 * zoom, sy); }
      ctx.stroke();
    }
    if (s.tileGrid > 1 && zoom * s.tileGrid >= 6) {
      ctx.strokeStyle = 'rgba(120,200,255,0.45)';
      ctx.beginPath();
      for (let x = 0; x <= W; x += s.tileGrid) { const sx = Math.round(ox + x * zoom) + 0.5; ctx.moveTo(sx, oy); ctx.lineTo(sx, oy + H * zoom); }
      for (let y = 0; y <= H; y += s.tileGrid) { const sy = Math.round(oy + y * zoom) + 0.5; ctx.moveTo(ox, sy); ctx.lineTo(ox + W * zoom, sy); }
      ctx.stroke();
    }
    // UV layout
    if (s.uvOverlay) {
      const path = this.uvOverlay(doc);
      if (path) {
        ctx.save();
        ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * ox, dpr * oy);
        ctx.strokeStyle = this.colors.uv;
        ctx.lineWidth = 1 / zoom;
        ctx.stroke(path);
        ctx.restore();
      }
    }
    // image border
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1;
    ctx.strokeRect(Math.round(ox) - 0.5, Math.round(oy) - 0.5, Math.round(W * zoom) + 1, Math.round(H * zoom) + 1);
    // symmetry axes
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = 'rgba(120,220,255,0.7)';
    if (s.mirrorX) { ctx.beginPath(); ctx.moveTo(ox + (W / 2) * zoom, oy); ctx.lineTo(ox + (W / 2) * zoom, oy + H * zoom); ctx.stroke(); }
    if (s.mirrorY) { ctx.beginPath(); ctx.moveTo(ox, oy + (H / 2) * zoom); ctx.lineTo(ox + W * zoom, oy + (H / 2) * zoom); ctx.stroke(); }
    // selection
    if (doc.selection) {
      const r = doc.selection;
      ctx.strokeStyle = '#000'; ctx.setLineDash([]);
      ctx.strokeRect(ox + r.x * zoom + 0.5, oy + r.y * zoom + 0.5, r.w * zoom, r.h * zoom);
      ctx.strokeStyle = '#fff'; ctx.setLineDash([5, 4]);
      ctx.strokeRect(ox + r.x * zoom + 0.5, oy + r.y * zoom + 0.5, r.w * zoom, r.h * zoom);
    }
    ctx.setLineDash([]);
    if (this.guide) {
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.beginPath(); ctx.moveTo(this.guide.x0, this.guide.y0); ctx.lineTo(this.guide.x1, this.guide.y1); ctx.stroke();
    }
    // brush cursor
    const t = s.tool, o = this.app.painter.opts;
    if (this.hover && (t === 'brush' || t === 'pencil' || t === 'eraser' || t === 'smudge' || t === 'blur')) {
      const q = this.toImage(this.hover.x, this.hover.y);
      const aliased = t === 'pencil' || (t === 'eraser' && doc.pixelArt);
      if (aliased) {
        const n = Math.max(1, Math.round(o.size));
        const px = Math.floor(q.x - n / 2 + 0.5), py = Math.floor(q.y - n / 2 + 0.5);
        ctx.strokeStyle = '#000'; ctx.strokeRect(ox + px * zoom - 0.5, oy + py * zoom - 0.5, n * zoom + 1, n * zoom + 1);
        ctx.strokeStyle = '#fff'; ctx.strokeRect(ox + px * zoom + 0.5, oy + py * zoom + 0.5, n * zoom - 1, n * zoom - 1);
      } else {
        const r = Math.max(1.5, (o.size / 2) * zoom);
        ctx.strokeStyle = 'rgba(0,0,0,0.7)'; ctx.beginPath(); ctx.arc(this.hover.x, this.hover.y, r + 1, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = '#fff'; ctx.beginPath(); ctx.arc(this.hover.x, this.hover.y, r, 0, Math.PI * 2); ctx.stroke();
      }
    }
    // zoom readout
    ctx.fillStyle = 'rgba(220,220,230,0.7)';
    ctx.font = '11px monospace';
    ctx.textAlign = 'right';
    ctx.fillText(`${W}×${H}  ${zoom >= 1 ? Math.round(zoom * 100) : (zoom * 100).toFixed(1)}%  ${doc.layer.name}`, this.width - 8, this.height - 8);
  }
}
