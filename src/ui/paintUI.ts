/* ======================================================================
 * Texture paint workspace UI: tool rail, quick chips, layers / brush /
 * palette panel and the texture & image dialogs.
 * ==================================================================== */
import type { UI } from './ui';
import { h, clear, icon, showMenu, MenuItem, dialog, toast } from './dom';
import { colorPicker, loadPalette, savePalette } from './colorPicker';
import { PAINT_TOOLS, PaintLayout } from '../modes/paint';
import { ImageDoc, BLEND_MODES, BlendMode, Layer, RGBA, hexToRGBA, copyRect, pasteRect, MAX_IMAGE_SIZE } from '../paint/imageDoc';
import { Adjustment, adjustLayer, flipDoc, rotateDoc, resizeDoc, canvasSizeDoc, cropDoc, extractPalette } from '../paint/adjust';
import { encodePNGBlob, decodeImage } from '../paint/imageStore';
import { openFile, readAsDataURL, saveFile, isAndroidApp } from '../io/files';
import { SceneObject } from '../core/scene';

const fmt = (x: number, d = 2) => String(Math.round(x * 10 ** d) / 10 ** d);

export class PaintUI {
  constructor(private ui: UI) {}
  private get app() { return this.ui.app; }
  private get painter() { return this.ui.app.painter; }
  private get doc() { return this.painter.doc(); }

  /* -------------------------------------------------------------- rail */
  rail(): HTMLElement[] {
    const p = this.painter, s = p.settings;
    const toolBtn = (t: typeof PAINT_TOOLS[number]) => this.ui.btn(t.icon, `${t.label}${t.key ? ` (${t.key})` : ''}${t.in3d ? '' : ' — 2D view'}`, () => p.setTool(t.tool), { active: s.tool === t.tool });
    const by = (names: string[]) => PAINT_TOOLS.filter((t) => names.includes(t.tool)).map(toolBtn);
    return [
      this.ui.group(...by(['brush', 'pencil', 'eraser', 'fill', 'picker'])),
      this.ui.group(...by(['smudge', 'blur', 'gradient'])),
      this.ui.group(...by(['line', 'rect', 'ellipse', 'select', 'move'])),
      this.ui.group(
        this.ui.menuBtn('texture', 'Texture', () => this.textureMenu()),
        this.ui.menuBtn('imageOps', 'Image (all layers)', () => this.imageMenu()),
        this.ui.menuBtn('adjust', 'Adjust layer', () => this.adjustMenu()),
        this.ui.menuBtn('pSelect', 'Selection', () => this.selectionMenu()),
        this.ui.btn('layers', 'Layers panel', () => { this.app.settings.panelOpen = !this.app.settings.panelOpen; this.ui.renderAll(); }, { active: this.app.settings.panelOpen }),
      ),
    ];
  }

  textureMenu(): MenuItem[] {
    const a = this.app.active, d = this.doc;
    return [
      { label: 'New texture…', action: () => this.newTextureDialog() },
      { label: 'Open image as texture…', action: () => this.loadAsTexture() },
      { label: 'Make current image paintable', disabled: !a?.material.texture || !!d, action: () => this.convert() },
      { separator: true, label: '' },
      { label: 'Import image as layer…', disabled: !d, action: () => this.importLayer() },
      { label: 'Export PNG (merged)', disabled: !d, action: () => this.exportPNG(false) },
      { label: 'Export active layer PNG', disabled: !d, action: () => this.exportPNG(true) },
      { separator: true, label: '' },
      { label: 'Detach texture from object', disabled: !d, danger: true, action: () => { if (!a) return; this.app.record('Detach texture'); a.material.image = null; this.app.changed(); this.ui.renderAll(); } },
    ];
  }

  imageMenu(): MenuItem[] {
    const p = this.painter, d = this.doc;
    const dis = !d;
    return [
      { label: 'Resize image…', disabled: dis, action: () => this.resizeDialog() },
      { label: 'Canvas size…', disabled: dis, action: () => this.canvasDialog() },
      { label: 'Crop to selection', disabled: !d?.selection, action: () => p.docOp('Crop', (doc) => { if (!doc.selection) return false; cropDoc(doc, doc.selection); }) },
      { separator: true, label: '' },
      { label: 'Flip horizontally', disabled: dis, action: () => p.docOp('Flip', (doc) => flipDoc(doc, true)) },
      { label: 'Flip vertically', disabled: dis, action: () => p.docOp('Flip', (doc) => flipDoc(doc, false)) },
      { label: 'Rotate 90° clockwise', disabled: dis, action: () => p.docOp('Rotate', (doc) => rotateDoc(doc, 1)) },
      { label: 'Rotate 90° counter-clockwise', disabled: dis, action: () => p.docOp('Rotate', (doc) => rotateDoc(doc, -1)) },
      { label: 'Rotate 180°', disabled: dis, action: () => p.docOp('Rotate', (doc) => rotateDoc(doc, 2)) },
      { separator: true, label: '' },
      { label: 'Flatten layers', disabled: !d || d.layers.length < 2, action: () => p.docOp('Flatten', (doc) => doc.flatten()) },
      { label: 'Pixel-art mode', checked: !!d?.pixelArt, disabled: dis, action: () => { if (!d) return; d.pixelArt = !d.pixelArt; this.app.paintChanged(true); this.ui.renderAll(); } },
    ];
  }

  adjustMenu(): MenuItem[] {
    const d = this.doc, dis = !d;
    const quick = (label: string, adj: Adjustment) => ({ label, disabled: dis, action: () => this.applyAdjust(label, adj) });
    return [
      quick('Invert colours', { kind: 'invert' }),
      quick('Desaturate', { kind: 'desaturate' }),
      { label: 'Hue / saturation / lightness…', disabled: dis, action: () => this.liveAdjust('Hue / saturation', [
        { name: 'Hue', min: -180, max: 180, step: 1, value: 0 }, { name: 'Saturation', min: -1, max: 1, step: 0.01, value: 0 }, { name: 'Lightness', min: -1, max: 1, step: 0.01, value: 0 },
      ], (v) => ({ kind: 'hsl', hue: v[0], sat: v[1], light: v[2] })) },
      { label: 'Brightness / contrast…', disabled: dis, action: () => this.liveAdjust('Brightness / contrast', [
        { name: 'Brightness', min: -1, max: 1, step: 0.01, value: 0 }, { name: 'Contrast', min: -0.95, max: 0.95, step: 0.01, value: 0 },
      ], (v) => ({ kind: 'brightnessContrast', brightness: v[0], contrast: v[1] })) },
      { label: 'Posterize…', disabled: dis, action: () => this.liveAdjust('Posterize', [{ name: 'Levels', min: 2, max: 32, step: 1, value: 6 }], (v) => ({ kind: 'posterize', levels: v[0] })) },
      { separator: true, label: '' },
      quick('Reduce to palette', { kind: 'palette', colors: loadPalette(), dither: false }),
      quick('Reduce to palette (dithered)', { kind: 'palette', colors: loadPalette(), dither: true }),
      { label: 'Outline (primary colour)', disabled: dis, action: () => this.applyAdjust('Outline', { kind: 'outline', color: this.painter.color(), diagonal: false }) },
      { label: 'Outline with corners', disabled: dis, action: () => this.applyAdjust('Outline', { kind: 'outline', color: this.painter.color(), diagonal: true }) },
      quick('Hard alpha (no half-transparency)', { kind: 'alphaThreshold', threshold: 128 }),
    ];
  }

  selectionMenu(): MenuItem[] {
    const d = this.doc, p = this.painter;
    const redraw = () => { this.app.paintRedraw(); this.ui.renderEditBar(); };
    return [
      { label: 'Select all', disabled: !d, action: () => { if (d) { d.selection = { x: 0, y: 0, w: d.width, h: d.height }; redraw(); } } },
      { label: 'Deselect', hint: 'Esc', disabled: !d?.selection, action: () => { if (d) { d.selection = null; redraw(); } } },
      { separator: true, label: '' },
      { label: 'Fill with primary colour', disabled: !d, action: () => this.applyAdjust('Fill', { kind: 'fillColor', color: p.color() }) },
      { label: 'Clear (transparent)', disabled: !d, action: () => this.applyAdjust('Clear', { kind: 'clear' }) },
      { label: 'Copy to new layer', disabled: !d?.selection, action: () => p.docOp('Copy to layer', (doc) => {
        const r = doc.selection!;
        const px = copyRect(doc.layer.data, doc.width, r);
        const data = new Uint8ClampedArray(doc.width * doc.height * 4);
        pasteRect(data, doc.width, r, px);
        doc.addLayer(`${doc.layer.name} part`, data);
      }) },
      { label: 'Wrap painting around edges', checked: !!d?.wrap, disabled: !d, action: () => { if (d) { d.wrap = !d.wrap; redraw(); } } },
    ];
  }

  /* -------------------------------------------------------------- edit bar chips */
  editBar(): Node[] {
    const p = this.painter, s = p.settings, o = p.opts, d = this.doc, ui = this.ui;
    const t = s.tool;
    const chip = (iconName: string, on: boolean, action: () => void, name: string) =>
      h('button', { class: `chip${on ? ' on' : ''}`, tip: name, onclick: action }, icon(iconName, 20));
    const swatch = (which: 'primary' | 'secondary') => {
      const hex = which === 'primary' ? s.primary : s.secondary, a = which === 'primary' ? s.primaryAlpha : s.secondaryAlpha;
      return h('button', { class: `chip colorchip${which === 'secondary' ? ' second' : ''}`, tip: `${which === 'primary' ? 'Primary' : 'Secondary'} colour ${hex}${a < 255 ? ` · ${Math.round((a / 255) * 100)}%` : ''}`, onclick: () => this.colorDialog(which) },
        h('span', { class: 'swatch-fill', style: `background:${hex};opacity:${Math.max(0.15, a / 255)}` }));
    };
    const items: Node[] = [
      swatch('primary'), swatch('secondary'),
      chip('swap', false, () => { p.swapColors(); }, 'Swap colours (X)'),
      h('span', { class: 'chip-sep' }),
    ];
    const sizeable = ['brush', 'pencil', 'eraser', 'smudge', 'blur', 'line', 'rect', 'ellipse'].includes(t);
    if (sizeable) items.push(ui.slider('radius', 'Size (texels)', o.size, 1, t === 'pencil' || ((t === 'line' || t === 'rect' || t === 'ellipse') && d?.pixelArt) ? 32 : 200, 1, (v) => { o.size = v; p.saveSettings(); this.app.paintRedraw(); }, 'px'));
    if (t !== 'picker' && t !== 'select' && t !== 'move') items.push(ui.slider('opacity', t === 'smudge' || t === 'blur' ? 'Strength' : 'Opacity', o.opacity, 0.01, 1, 0.01, (v) => { o.opacity = v; p.saveSettings(); }));
    if (t === 'brush' || t === 'eraser') items.push(ui.slider('hardness', 'Hardness', o.hardness, 0, 1, 0.01, (v) => { o.hardness = v; p.saveSettings(); this.app.paintRedraw(); }));
    if (t === 'fill') items.push(ui.slider('strength', 'Tolerance', o.tolerance, 0, 255, 1, (v) => { o.tolerance = v; p.saveSettings(); }));
    items.push(h('span', { class: 'chip-sep' }));
    items.push(chip('mirror', s.mirrorX, () => { s.mirrorX = !s.mirrorX; p.saveSettings(); this.ui.renderEditBar(); this.app.paintRedraw(); }, 'Mirror painting left / right (3D: across X)'));
    items.push(chip('mirrorY', s.mirrorY, () => { s.mirrorY = !s.mirrorY; p.saveSettings(); this.ui.renderEditBar(); this.app.paintRedraw(); }, 'Mirror painting top / bottom (2D view)'));
    if (d) items.push(chip('wrap', d.wrap, () => { d.wrap = !d.wrap; this.ui.renderEditBar(); this.app.paintRedraw(); }, 'Wrap around edges (seamless tiles)'));
    const viewBtn: HTMLButtonElement = h('button', { class: 'chip', tip: 'Image view options', onclick: () => showMenu(viewBtn, [
      { label: 'Pixel grid (zoomed in)', checked: s.pixelGrid, action: () => { s.pixelGrid = !s.pixelGrid; p.saveSettings(); this.app.paintRedraw(); } },
      { label: 'UV layout overlay', checked: s.uvOverlay, action: () => { s.uvOverlay = !s.uvOverlay; p.saveSettings(); this.app.paintRedraw(); } },
      { label: 'Tiled preview (3×3)', checked: s.tilePreview, action: () => { s.tilePreview = !s.tilePreview; p.saveSettings(); this.app.paintRedraw(); } },
      { label: 'Tile grid', submenu: () => [0, 8, 16, 32, 64].map((n) => ({ label: n ? `Every ${n} px` : 'Off', checked: s.tileGrid === n, action: () => { s.tileGrid = n; p.saveSettings(); this.app.paintRedraw(); } })) },
      { separator: true, label: '' },
      { label: 'Fit image in view', action: () => this.ui.tex.fit() },
      { label: 'Actual size (100%)', action: () => this.ui.tex.actualSize() },
    ], 'Image view') }, icon('viewMenu', 20));
    items.push(viewBtn);
    const layouts: [PaintLayout, string][] = [['split', '3D + image side by side'], ['2d', 'Image only'], ['3d', '3D only']];
    const layBtn: HTMLButtonElement = h('button', { class: 'chip', tip: `Layout: ${layouts.find((l) => l[0] === s.layout)![1]}`, onclick: () => showMenu(layBtn, layouts.map(([l, label]) => ({ label, checked: s.layout === l, action: () => { s.layout = l; p.saveSettings(); this.ui.renderAll(); } })), 'Layout') }, icon('layout', 20), h('span', { class: 'chip-text' }, s.layout === 'split' ? '3D|2D' : s.layout === '2d' ? '2D' : '3D'));
    items.push(layBtn);
    return items;
  }

  /* -------------------------------------------------------------- panel */
  panel(): Node[] {
    const out: Node[] = [];
    const sec = (title: string, ...c: (Node | null)[]) => h('section', { class: 'psec' }, h('h3', {}, title), ...c);
    const d = this.doc, a = this.app.active;
    if (!a) return out;
    if (!d) {
      out.push(sec('Texture',
        h('p', { class: 'note' }, 'This object has no paintable texture yet.'),
        h('div', { class: 'row' },
          h('button', { class: 'tiny', onclick: () => this.newTextureDialog() }, 'New texture'),
          a.material.texture ? h('button', { class: 'tiny', onclick: () => this.convert() }, 'Paint on current image') : null,
          h('button', { class: 'tiny', onclick: () => this.loadAsTexture() }, 'Open image'))));
      return out;
    }
    out.push(this.layersSection(d), this.brushSection(), this.paletteSection(), this.docSection(d, a));
    return out;
  }

  private layersSection(d: ImageDoc): Node {
    const app = this.app, p = this.painter;
    const propUndo = <K extends keyof Layer>(l: Layer, key: K, before: Layer[K], after: Layer[K], label: string) => {
      const set = (v: Layer[K]) => { const x = d.layers.find((y) => y.id === l.id); if (x) { x[key] = v; d.markAll(); app.paintChanged(false); } };
      app.history.pushCustom({ label, bytes: 64, undo: () => set(before), redo: () => set(after) });
    };
    const rows = h('div', { class: 'outliner layers' });
    for (let i = d.layers.length - 1; i >= 0; i--) {
      const l = d.layers[i];
      rows.append(h('div', { class: `orow${i === d.active ? ' sel act' : ''}`, onclick: () => { d.active = i; app.emit('paint'); app.paintRedraw(); } },
        h('span', { class: 'oname' }, l.name),
        h('span', { class: 'ostat' }, `${l.blend !== 'normal' ? l.blend.slice(0, 4) + ' ' : ''}${Math.round(l.opacity * 100)}%${l.lockAlpha ? ' α' : ''}`),
        h('button', { class: 'iconbtn small', tip: l.visible ? 'Hide layer' : 'Show layer', onclick: (e: Event) => { e.stopPropagation(); const v = l.visible; l.visible = !v; d.markAll(); propUndo(l, 'visible', v, !v, 'Layer visibility'); app.paintChanged(); } }, icon(l.visible ? 'eye' : 'eyeoff', 18)),
      ));
    }
    const l = d.layer;
    const opacity = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: String(l.opacity) }) as HTMLInputElement;
    let op0 = l.opacity;
    opacity.addEventListener('pointerdown', () => { op0 = l.opacity; });
    opacity.addEventListener('input', () => { l.opacity = +opacity.value; d.markAll(); app.paintChanged(false, false); });
    opacity.addEventListener('change', () => { if (op0 !== l.opacity) propUndo(l, 'opacity', op0, l.opacity, 'Layer opacity'); app.emit('paint'); });
    const name = h('input', { class: 'text', value: l.name }) as HTMLInputElement;
    name.addEventListener('change', () => { const b = l.name; l.name = name.value || b; propUndo(l, 'name', b, l.name, 'Rename layer'); app.emit('paint'); });
    const blend = h('select', { class: 'select', onchange: (e: Event) => { const b = l.blend; l.blend = (e.target as HTMLSelectElement).value as BlendMode; d.markAll(); propUndo(l, 'blend', b, l.blend, 'Blend mode'); app.paintChanged(); } },
      BLEND_MODES.map((m) => h('option', { value: m, selected: m === l.blend }, m)));
    const lb = (iconName: string, tipText: string, fn: () => void, dis = false) => h('button', { class: 'iconbtn small', tip: tipText, disabled: dis, onclick: fn }, icon(iconName, 18));
    return h('section', { class: 'psec' }, h('h3', {}, `Layers · ${d.layers.length}`),
      rows,
      h('div', { class: 'row tight' },
        lb('plus', 'New layer', () => p.docOp('New layer', (doc) => { doc.addLayer(); }), d.layers.length >= 24),
        lb('duplicate', 'Duplicate layer', () => p.docOp('Duplicate layer', (doc) => { doc.duplicateLayer(); }), d.layers.length >= 24),
        lb('trash', 'Delete layer', () => p.docOp('Delete layer', (doc) => doc.removeLayer())),
        lb('redo', 'Move layer up', () => p.docOp('Move layer', (doc) => doc.moveLayer(doc.active, 1)), d.active >= d.layers.length - 1),
        lb('undo', 'Move layer down', () => p.docOp('Move layer', (doc) => doc.moveLayer(doc.active, -1)), d.active <= 0),
        lb('merge', 'Merge down', () => p.docOp('Merge down', (doc) => doc.mergeDown()), d.active <= 0),
      ),
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Name'), name),
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Opacity'), opacity),
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Blend'), blend,
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: l.lockAlpha, onchange: (e: Event) => { const b = l.lockAlpha; l.lockAlpha = (e.target as HTMLInputElement).checked; propUndo(l, 'lockAlpha', b, l.lockAlpha, 'Lock alpha'); app.emit('paint'); } }), 'Lock alpha')),
    );
  }

  private brushSection(): Node {
    const p = this.painter, s = p.settings, o = p.opts, t = s.tool;
    const info = PAINT_TOOLS.find((x) => x.tool === t)!;
    const save = () => { p.saveSettings(); this.ui.renderEditBar(); this.app.paintRedraw(); };
    const range = (label: string, v: number, min: number, max: number, step: number, set: (x: number) => void) => {
      const val = h('span', { class: 'slider-val' }, fmt(v));
      const r = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(v) }) as HTMLInputElement;
      r.addEventListener('input', () => { set(+r.value); val.textContent = fmt(+r.value); save(); });
      return h('div', { class: 'row' }, h('span', { class: 'vlabel' }, label), r, val);
    };
    const check = (label: string, v: boolean, set: (x: boolean) => void) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v, onchange: (e: Event) => { set((e.target as HTMLInputElement).checked); save(); } }), label);
    const seg = <T extends string>(label: string, opts: [T, string][], cur: T, set: (v: T) => void) =>
      h('div', { class: 'row seg' }, h('span', { class: 'vlabel' }, label), opts.map(([v, l]) => h('button', { class: `segbtn${cur === v ? ' on' : ''}`, onclick: () => { set(v); save(); this.ui.renderPanel(); } }, l)));
    const rows: (Node | null)[] = [];
    const freehand = ['brush', 'pencil', 'eraser', 'smudge', 'blur'].includes(t);
    if (freehand || ['line', 'rect', 'ellipse'].includes(t)) rows.push(range('Size', o.size, 1, 256, 1, (x) => (o.size = x)));
    if (t !== 'picker' && t !== 'select' && t !== 'move') rows.push(range(t === 'smudge' || t === 'blur' ? 'Strength' : 'Opacity', o.opacity, 0.01, 1, 0.01, (x) => (o.opacity = x)));
    if (['brush', 'eraser', 'smudge', 'blur'].includes(t)) rows.push(range('Hardness', o.hardness, 0, 1, 0.01, (x) => (o.hardness = x)));
    if (t === 'brush') rows.push(range('Flow', o.flow, 0.02, 1, 0.01, (x) => (o.flow = x)), range('Spacing', o.spacing, 0.02, 1, 0.01, (x) => (o.spacing = x)));
    if (freehand || ['line', 'rect', 'ellipse'].includes(t)) rows.push(seg('Tip', [['round', 'Round'], ['square', 'Square']], o.shape, (v) => (o.shape = v)));
    if (freehand) rows.push(check('Pen pressure → size', o.pressureSize, (x) => (o.pressureSize = x)), check('Pen pressure → opacity', o.pressureOpacity, (x) => (o.pressureOpacity = x)));
    if (t === 'pencil') rows.push(check('Pixel-perfect lines (1 px)', o.pixelPerfect, (x) => (o.pixelPerfect = x)));
    if (t === 'pencil' || t === 'fill' || t === 'line' || t === 'rect' || t === 'ellipse') rows.push(range('Dither', o.dither, 0.0625, 1, 0.0625, (x) => (o.dither = x)));
    if (t === 'fill') rows.push(range('Tolerance', o.tolerance, 0, 255, 1, (x) => (o.tolerance = x)), check('Contiguous', o.contiguous, (x) => (o.contiguous = x)), check('Sample all layers', o.sampleMerged, (x) => (o.sampleMerged = x)));
    if (t === 'picker') rows.push(check('Sample all layers', o.sampleMerged, (x) => (o.sampleMerged = x)));
    if (t === 'rect' || t === 'ellipse') rows.push(check('Filled', o.filled, (x) => (o.filled = x)));
    if (t === 'gradient') rows.push(check('Fade to transparent (else to secondary)', s.gradientToTransparent, (x) => (s.gradientToTransparent = x)), h('p', { class: 'note' }, 'Drag across the image. In pixel-art mode the gradient is dithered into bands.'));
    if (t === 'move') rows.push(h('p', { class: 'note' }, 'Drag to move the active layer, or only the selection, by whole pixels.'));
    if (t === 'select') rows.push(h('p', { class: 'note' }, 'Drag a rectangle: painting, fills and adjustments stay inside it. Tap to deselect.'));
    if (!info.in3d) rows.push(h('p', { class: 'note' }, 'This tool works in the 2D image view.'));
    return h('section', { class: 'psec' }, h('h3', {}, `Tool · ${info.label}`), ...rows);
  }

  private paletteSection(): Node {
    const p = this.painter;
    const box = h('div', { class: 'cp-palette' });
    const pal = loadPalette();
    pal.forEach((c) => {
      const b = h('button', { class: `cp-chip${c.toLowerCase() === p.settings.primary.toLowerCase() ? ' on' : ''}`, style: `background:${c}`, tip: `${c} — tap: primary, hold: secondary`, onclick: () => p.setColor(hexToRGBA(c)) });
      b.addEventListener('contextmenu', (e) => { e.preventDefault(); p.setColor(hexToRGBA(c), 'secondary'); });
      box.append(b);
    });
    box.append(h('button', { class: 'cp-chip cp-add', tip: 'Add primary colour to the palette', onclick: () => { const q = loadPalette(); if (!q.includes(p.settings.primary)) { q.push(p.settings.primary); savePalette(q); this.ui.renderPanel(); } } }, icon('plus', 14)));
    return h('section', { class: 'psec' }, h('h3', {}, 'Palette'), box,
      h('div', { class: 'row' },
        h('button', { class: 'tiny', onclick: () => { const d = this.doc; if (!d) return; const c = extractPalette(d, 48); if (!c.length) { toast('No opaque colours in the image'); return; } savePalette(c); this.ui.renderPanel(); toast(`Palette: ${c.length} colours from the image`); } }, 'From image'),
        h('button', { class: 'tiny', onclick: () => { const q = loadPalette(); const i = q.indexOf(p.settings.primary); if (i >= 0) { q.splice(i, 1); savePalette(q); this.ui.renderPanel(); } } }, 'Remove primary'),
      ));
  }

  private docSection(d: ImageDoc, a: SceneObject): Node {
    const app = this.app;
    const check = (label: string, v: boolean, set: (x: boolean) => void) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v, onchange: (e: Event) => { set((e.target as HTMLInputElement).checked); } }), label);
    const mat = (label: string, set: () => void) => { app.record(label); set(); app.changed(); };
    return h('section', { class: 'psec' }, h('h3', {}, 'Texture'),
      h('div', { class: 'note' }, `${d.name} · ${d.width}×${d.height} · ${d.layers.length} layer${d.layers.length > 1 ? 's' : ''} · ${(d.bytes / 1048576).toFixed(1)} MB`),
      check('Pixel-art mode (crisp pixels in 3D)', d.pixelArt, (x) => { d.pixelArt = x; app.paintChanged(true); this.ui.renderAll(); }),
      check('Wrap painting around edges', d.wrap, (x) => { d.wrap = x; this.ui.renderEditBar(); }),
      check('Alpha clip (cut-outs: leaves, sprites)', !!a.material.alphaClip, (x) => mat('Alpha clip', () => (a.material.alphaClip = x))),
      check('Smooth transparency', !!a.material.blendAlpha, (x) => mat('Transparency', () => (a.material.blendAlpha = x))),
      check('Shadeless (show texture colours as painted)', !!a.material.unlit, (x) => mat('Shadeless', () => (a.material.unlit = x))),
    );
  }

  /* -------------------------------------------------------------- dialogs */
  colorDialog(which: 'primary' | 'secondary') {
    const p = this.painter, s = p.settings;
    const cur = which === 'primary' ? s.primary : s.secondary;
    let alpha = which === 'primary' ? s.primaryAlpha : s.secondaryAlpha;
    const apply = (hex: string) => { p.setColor(hexToRGBA(hex, alpha), which); this.ui.renderEditBar(); };
    const picker = colorPicker({ id: `paint-${which}`, value: cur, onInput: apply, onCommit: apply });
    const aVal = h('span', { class: 'slider-val' }, `${Math.round((alpha / 255) * 100)}%`);
    const aIn = h('input', { type: 'range', min: '0', max: '255', step: '1', value: String(alpha) }) as HTMLInputElement;
    aIn.addEventListener('input', () => { alpha = +aIn.value; aVal.textContent = `${Math.round((alpha / 255) * 100)}%`; apply(which === 'primary' ? s.primary : s.secondary); });
    dialog(which === 'primary' ? 'Primary colour' : 'Secondary colour', h('div', {}, picker, h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Alpha'), aIn, aVal)));
  }

  /** Open the new-texture dialog when entering paint mode without a texture. */
  ensureTexture() {
    const a = this.app.active;
    if (!a || this.doc) return;
    if (a.material.texture) { this.convert(); return; }
    this.newTextureDialog();
  }

  newTextureDialog() {
    const app = this.app, a = app.active;
    if (!a) { toast('Select an object first'); return; }
    let w = 128, hgt = 128, pixel = true;
    let bg: 'material' | 'white' | 'transparent' | 'primary' = 'material';
    const wIn = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(w) }) as HTMLInputElement;
    const hIn = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(hgt) }) as HTMLInputElement;
    const pixelChk = h('input', { type: 'checkbox', checked: pixel }) as HTMLInputElement;
    const presets = h('div', { class: 'seg' });
    const drawPresets = () => {
      clear(presets);
      presets.append(...[16, 32, 64, 128, 256, 512, 1024, 2048].map((n) => h('button', { class: `segbtn${w === n && hgt === n ? ' on' : ''}`, onclick: () => { w = hgt = n; wIn.value = hIn.value = String(n); pixel = n <= 128; pixelChk.checked = pixel; drawPresets(); } }, String(n))));
    };
    drawPresets();
    wIn.addEventListener('change', () => { w = clampSize(+wIn.value || w); wIn.value = String(w); drawPresets(); });
    hIn.addEventListener('change', () => { hgt = clampSize(+hIn.value || hgt); hIn.value = String(hgt); drawPresets(); });
    pixelChk.addEventListener('change', () => (pixel = pixelChk.checked));
    const bgSeg = h('div', { class: 'seg' });
    const drawBg = () => { clear(bgSeg); bgSeg.append(...([['material', 'Material colour'], ['white', 'White'], ['primary', 'Primary'], ['transparent', 'Transparent']] as const).map(([v, l]) => h('button', { class: `segbtn${bg === v ? ' on' : ''}`, onclick: () => { bg = v; drawBg(); } }, l))); };
    drawBg();
    const body = h('div', { class: 'settings' },
      h('h4', {}, 'Size'), presets,
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Width'), wIn, h('span', { class: 'vlabel' }, 'Height'), hIn),
      h('label', { class: 'check' }, pixelChk, 'Pixel art (crisp nearest-neighbour pixels, pencil tools)'),
      h('h4', {}, 'Background'), bgSeg,
      h('p', { class: 'note' }, 'Large textures use more memory: 1024² ≈ 4 MB per layer, 2048² ≈ 16 MB. 1024 or less is best on mid-range phones.'),
      a.material.image ? h('p', { class: 'note' }, 'The object already has a texture; this replaces it (undo brings it back).') : null,
    );
    dialog('New texture', body, [{ label: 'Cancel' }, {
      label: 'Create', primary: true, action: () => {
        const fill: RGBA | null = bg === 'transparent' ? null : bg === 'white' ? [255, 255, 255, 255] : bg === 'primary' ? this.painter.color() : hexToRGBA(a.material.color);
        this.painter.createTexture(a, clampSize(w), clampSize(hgt), { pixelArt: pixel, fill });
        if (pixel && this.painter.settings.tool === 'brush') this.painter.setTool('pencil');
        this.ui.tex.fit();
        this.ui.renderAll();
      },
    }]);
  }

  private async convert() {
    const a = this.app.active;
    if (!a) return;
    try { await this.painter.convertTexture(a); this.ui.tex.fit(); this.ui.renderAll(); toast('The image is now a paintable texture'); }
    catch (e) { toast(`Could not read the image: ${(e as Error).message}`); }
  }

  async loadAsTexture() {
    const a = this.app.active;
    if (!a) return;
    const f = await openFile('image/*');
    if (!f) return;
    try {
      const img = await decodeImage(await readAsDataURL(f), MAX_IMAGE_SIZE);
      this.painter.createTexture(a, img.width, img.height, { pixelArt: img.width <= 128 && img.height <= 128, fill: null, data: img.data, name: f.name.replace(/\.[^.]+$/, '') });
      this.ui.tex.fit();
      this.ui.renderAll();
    } catch (e) { toast(`Could not open image: ${(e as Error).message}`); }
  }

  async importLayer() {
    const d = this.doc;
    if (!d) return;
    const f = await openFile('image/*');
    if (!f) return;
    try {
      const img = await decodeImage(await readAsDataURL(f), MAX_IMAGE_SIZE);
      // fit into the document (nearest for pixel art)
      const tmp = new ImageDoc(img.width, img.height, { pixelArt: d.pixelArt });
      tmp.layer.data.set(img.data);
      if (img.width !== d.width || img.height !== d.height) {
        const k = Math.min(d.width / img.width, d.height / img.height);
        resizeDoc(tmp, Math.max(1, Math.round(img.width * k)), Math.max(1, Math.round(img.height * k)), !d.pixelArt);
        canvasSizeDoc(tmp, d.width, d.height, 0.5, 0.5);
      }
      this.painter.docOp('Import layer', (doc) => { doc.addLayer(f.name.replace(/\.[^.]+$/, ''), tmp.layer.data); });
    } catch (e) { toast(`Could not import: ${(e as Error).message}`); }
  }

  async exportPNG(layerOnly: boolean) {
    const d = this.doc;
    if (!d) return;
    const data = layerOnly ? d.layer.data : d.composite();
    const name = `${(layerOnly ? `${d.name}_${d.layer.name}` : d.name).replace(/[^\w.-]+/g, '_')}.png`;
    await saveFile(name, 'image/png', await encodePNGBlob(data, d.width, d.height));
    if (!isAndroidApp()) toast(`Exported ${name}`);
  }

  private applyAdjust(label: string, adj: Adjustment) {
    const d = this.doc;
    if (!d) return;
    this.painter.commit(d, adjustLayer(d, adj), label);
  }

  /** Adjustment dialog with live preview on the active layer. */
  private liveAdjust(title: string, params: { name: string; min: number; max: number; step: number; value: number }[], make: (v: number[]) => Adjustment) {
    const d = this.doc;
    if (!d) return;
    const l = d.layer;
    const r = d.selection ?? { x: 0, y: 0, w: d.width, h: d.height };
    const orig = copyRect(l.data, d.width, r);
    const vals = params.map((p) => p.value);
    const restore = () => { pasteRect(l.data, d.width, r, orig); d.markDirty(r); };
    let pending = 0;
    const preview = () => {
      cancelAnimationFrame(pending);
      pending = requestAnimationFrame(() => { restore(); adjustLayer(d, make(vals)); this.app.paintChanged(false, false); });
    };
    const rows = params.map((p, i) => {
      const val = h('span', { class: 'slider-val' }, fmt(p.value));
      const inp = h('input', { type: 'range', min: String(p.min), max: String(p.max), step: String(p.step), value: String(p.value) }) as HTMLInputElement;
      inp.addEventListener('input', () => { vals[i] = +inp.value; val.textContent = fmt(vals[i]); preview(); });
      return h('div', { class: 'row' }, h('span', { class: 'vlabel' }, p.name), inp, val);
    });
    const close = dialog(title, h('div', {}, ...rows), [
      { label: 'Cancel', action: () => { cancelAnimationFrame(pending); restore(); this.app.paintChanged(); } },
      { label: 'Apply', primary: true, action: () => { cancelAnimationFrame(pending); restore(); this.applyAdjust(title, make(vals)); } },
    ]);
    void close;
  }

  private resizeDialog() {
    const d = this.doc;
    if (!d) return;
    let w = d.width, hh = d.height, keep = true, smooth = !d.pixelArt;
    const wIn = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(w) }) as HTMLInputElement;
    const hIn = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(hh) }) as HTMLInputElement;
    wIn.addEventListener('change', () => { w = clampSize(+wIn.value || w); wIn.value = String(w); if (keep) { hh = clampSize(Math.round((w * d.height) / d.width)); hIn.value = String(hh); } });
    hIn.addEventListener('change', () => { hh = clampSize(+hIn.value || hh); hIn.value = String(hh); if (keep) { w = clampSize(Math.round((hh * d.width) / d.height)); wIn.value = String(w); } });
    const quick = h('div', { class: 'seg' }, [0.25, 0.5, 2, 4].map((k) => h('button', { class: 'segbtn', onclick: () => { w = clampSize(Math.round(d.width * k)); hh = clampSize(Math.round(d.height * k)); wIn.value = String(w); hIn.value = String(hh); } }, `×${k}`)));
    dialog('Resize image', h('div', { class: 'settings' },
      quick,
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Width'), wIn, h('span', { class: 'vlabel' }, 'Height'), hIn),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: keep, onchange: (e: Event) => (keep = (e.target as HTMLInputElement).checked) }), 'Keep aspect ratio'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: smooth, onchange: (e: Event) => (smooth = (e.target as HTMLInputElement).checked) }), 'Smooth resampling (off = nearest, for pixel art)'),
    ), [{ label: 'Cancel' }, { label: 'Resize', primary: true, action: () => { this.painter.docOp('Resize image', (doc) => resizeDoc(doc, w, hh, smooth)); this.ui.tex.fit(); this.ui.renderAll(); } }]);
  }

  private canvasDialog() {
    const d = this.doc;
    if (!d) return;
    let w = d.width, hh = d.height, ax = 0.5, ay = 0.5;
    const wIn = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(w) }) as HTMLInputElement;
    const hIn = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(hh) }) as HTMLInputElement;
    wIn.addEventListener('change', () => { w = clampSize(+wIn.value || w); wIn.value = String(w); });
    hIn.addEventListener('change', () => { hh = clampSize(+hIn.value || hh); hIn.value = String(hh); });
    const grid = h('div', { class: 'anchor-grid' });
    const draw = () => {
      clear(grid);
      for (const y of [0, 0.5, 1]) for (const x of [0, 0.5, 1]) grid.append(h('button', { class: `segbtn${ax === x && ay === y ? ' on' : ''}`, onclick: () => { ax = x; ay = y; draw(); } }, ax === x && ay === y ? '■' : '·'));
    };
    draw();
    dialog('Canvas size', h('div', { class: 'settings' },
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Width'), wIn, h('span', { class: 'vlabel' }, 'Height'), hIn),
      h('h4', {}, 'Anchor'), grid,
      h('p', { class: 'note' }, 'Pixels keep their size; the image is padded with transparency or cropped. UVs are not changed.'),
    ), [{ label: 'Cancel' }, { label: 'Apply', primary: true, action: () => { this.painter.docOp('Canvas size', (doc) => canvasSizeDoc(doc, w, hh, ax, ay)); this.ui.tex.fit(); this.ui.renderAll(); } }]);
  }

  /** Status-bar hint for paint mode. */
  hint(): string {
    const p = this.painter, t = p.settings.tool;
    if (!this.doc) return 'No texture: Texture menu → New texture (or open an image)';
    const info = PAINT_TOOLS.find((x) => x.tool === t)!;
    if (t === 'fill') return 'Fill: tap in the image to flood fill · tap a face in 3D to fill that face';
    if (t === 'picker') return 'Picker: tap the image or the model to pick a colour';
    if (!info.in3d) return `${info.label}: use the image view · 2 fingers pan/zoom`;
    return `${info.label}: paint on the model or the image · 2 fingers pan/zoom · 2-finger tap undo · X swaps colours · [ ] size`;
  }
}

function clampSize(n: number) { return Math.max(1, Math.min(MAX_IMAGE_SIZE, Math.round(n))); }
