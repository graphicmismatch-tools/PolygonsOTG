import { App, SelOp, ShapePlane, SHAPE_PLANE_LABEL } from '../app';
import { ShapeKind, SHAPE_LABEL } from '../core/shape';
import { AppMode } from '../render/viewport';
import { h, clear, icon, showMenu, MenuItem, dialog, toast, installTooltips } from './dom';
import { Theme, loadTheme, saveTheme, applyTheme, canvasColors, HUE_PRESETS, DEFAULT_THEME } from './theme';
import { PRIMITIVES } from '../core/primitives';
import { BRUSHES } from '../modes/sculpt';
import { UVEditor } from '../modes/uvEditor';
import { SceneObject } from '../core/scene';
import { exportOBJ, exportSTL, exportGLB, exportCheck, importOBJ, importGLTF, importSTL, serializeProject } from '../io/formats';
import { saveFile, openFile, readAsDataURL, isAndroidApp } from '../io/files';
import { Axis } from '../modes/transform';
import { V3 } from '../core/vec';
import { Modifier } from '../core/modifiers';
import { openInputTest } from './inputTest';
import { WEIGHT_TOOLS } from '../modes/weightPaint';
import * as rig from '../core/armature';
import { UVLayoutOptions, defaultLayoutOptions, drawUVLayout, uvLayoutSVG, uvLayoutPNG, uvLayoutCheck } from '../io/uvLayout';
import { colorPicker } from './colorPicker';
import { PaintUI } from './paintUI';
import { RIG_TEMPLATES, TemplateId } from '../core/rigTemplates';
import { presetsFor } from '../core/animPresets';
import { TextureEditor } from '../paint/textureEditor';
import { encodePNG, decodeImage } from '../paint/imageStore';
import { loadPerf, savePerf } from './perf';
import { ViewGizmo } from '../render/viewGizmo';

const MODES: { id: AppMode; label: string; short: string; icon: string }[] = [
  { id: 'object', label: 'Object', short: 'Object', icon: 'modeObject' },
  { id: 'edit', label: 'Edit', short: 'Edit', icon: 'modeEdit' },
  { id: 'sculpt', label: 'Sculpt', short: 'Sculpt', icon: 'modeSculpt' },
  { id: 'uv', label: 'UV editing', short: 'UV', icon: 'modeUV' },
  { id: 'weight', label: 'Weight paint', short: 'Weights', icon: 'modeWeight' },
  { id: 'pose', label: 'Pose', short: 'Pose', icon: 'modePose' },
  { id: 'paint', label: 'Texture paint', short: 'Paint', icon: 'modePaint' },
];
/** Modes offered for armature objects. */
const ARM_MODES: AppMode[] = ['object', 'edit', 'pose'];

const MOD_NAMES: Record<string, string> = { mirror: 'Mirror', subsurf: 'Subdivision', remesh: 'Remesh', decimate: 'Decimate', array: 'Array', solidify: 'Solidify', deform: 'Simple deform', smooth: 'Smooth', wave: 'Wave', armature: 'Armature', boolean: 'Boolean' };

const BRUSH_ICONS: Record<string, string> = {
  draw: 'brushDraw', clay: 'brushClay', inflate: 'brushInflate', smooth: 'brushSmooth',
  flatten: 'brushFlatten', pinch: 'brushPinch', crease: 'brushCrease', grab: 'brushGrab',
};

const deg = (r: number) => (r * 180) / Math.PI;
const rad = (d: number) => (d * Math.PI) / 180;
const fmt = (x: number, d = 3) => String(Math.round(x * 10 ** d) / 10 ** d);

export class UI {
  root: HTMLElement;
  topbar!: HTMLElement;
  rail!: HTMLElement;
  panel!: HTMLElement;
  view3d!: HTMLElement;
  viewUV!: HTMLElement;
  viewPaint!: HTMLElement;
  tex!: TextureEditor;
  paint = new PaintUI(this);
  modalBar!: HTMLElement;
  editBar!: HTMLElement;
  statusEl!: HTMLElement;
  timeline!: HTMLElement;
  uv!: UVEditor;
  app!: App;
  private panelScroll = 0;
  theme: Theme = loadTheme();

  constructor(root: HTMLElement) {
    this.root = root;
    this.build();
  }

  private build() {
    const canvas = h('canvas', { class: 'gl' });
    const overlay = h('canvas', { class: 'overlay' });
    this.view3d = h('div', { class: 'view view3d' }, canvas, overlay);
    const uvCanvas = h('canvas', { class: 'uvcanvas' });
    this.viewUV = h('div', { class: 'view viewuv hidden' }, uvCanvas);
    const texCanvas = h('canvas', { class: 'texcanvas' });
    this.viewPaint = h('div', { class: 'view viewpaint hidden' }, texCanvas);
    this.topbar = h('header', { class: 'topbar' });
    this.rail = h('nav', { class: 'rail' });
    this.panel = h('aside', { class: 'panel hidden' });
    this.modalBar = h('div', { class: 'modalbar hidden' });
    this.editBar = h('div', { class: 'editbar' });
    this.statusEl = h('div', { class: 'status' });
    this.timeline = h('div', { class: 'timeline hidden' });
    const workspace = h('div', { class: 'workspace' }, this.view3d, this.viewUV, this.viewPaint);
    const main = h('div', { class: 'main' }, this.rail, workspace, this.panel);
    this.root.append(this.topbar, main);
    this.view3d.append(this.editBar, this.modalBar, this.timeline, this.statusEl, this.navWidget());

    this.app = new App(canvas, overlay, this.view3d, { antialias: loadPerf().antialias });
    this.uv = new UVEditor(uvCanvas, this.viewUV, this.app);
    const app0 = this.app;
    const viewGizmo = new ViewGizmo(app0.vp.cam, (dx, dy) => { app0.vp.cam.orbit(dx, dy); app0.redraw(); }, (v) => app0.animateView(v));
    this.view3d.append(viewGizmo.el);
    app0.afterOverlay = () => viewGizmo.draw();
    const sizeGizmo = () => viewGizmo.resize(this.view3d.clientWidth < 520 ? 76 : 96, Math.min(window.devicePixelRatio || 1, 2.5));
    sizeGizmo();
    this.app.uvRedraw = () => this.uv.redraw();
    this.tex = new TextureEditor(texCanvas, this.viewPaint, this.app);
    this.app.paintRedraw = () => this.tex.redraw();
    this.tex.onPick = () => this.renderEditBar();
    this.app.maxDpr = loadPerf().maxDpr;
    this.uv.onModal = () => this.renderModal();
    installTooltips();
    this.loadInputSettings();
    this.setTheme(this.theme, false);

    const app = this.app;
    app.on('mode', () => { this.renderAll(); });
    app.on('change', () => {
      this.renderPanel(); this.renderStatus(); this.renderEditBar(); this.renderTimeline();
      // the top bar's mode tabs depend on what is selected (armatures get Pose, meshes get Sculpt/UV/Paint…)
      if (this.topKey() !== this.lastTopKey) this.renderTop();
    });
    app.on('shape', () => { this.renderEditBar(); this.renderStatus(); });
    app.on('modal', () => this.renderModal());
    app.on('history', () => this.renderTop());
    app.on('status', () => this.renderStatus());
    let paintUI = 0;
    app.on('paint', () => { cancelAnimationFrame(paintUI); paintUI = requestAnimationFrame(() => { if (app.mode === 'paint') { this.renderRail(); this.renderEditBar(); this.renderPanel(); this.renderStatus(); } }); });
    app.on('frame', () => this.renderTimeline());

    const ro = new ResizeObserver(() => { app.resize(); this.uv.resize(); sizeGizmo(); });
    ro.observe(this.view3d);
    ro.observe(this.viewUV);
    ro.observe(this.viewPaint);
    new ResizeObserver(() => this.tex.resize()).observe(this.viewPaint);
    // the status bar wraps to two lines on phones: keep the timeline sitting on top of it
    new ResizeObserver(() => this.view3d.style.setProperty('--status-h', `${this.statusEl.offsetHeight}px`)).observe(this.statusEl);
    window.addEventListener('resize', () => { app.resize(); this.uv.resize(); this.tex.resize(); });
    this.renderAll();
  }

  /** Persist pen/touch settings (they're device specific, so they live outside the project). */
  saveInputSettings() {
    const g = this.app.gestures.settings;
    try { localStorage.setItem('polygons-otg-input', JSON.stringify({ palmRejection: g.palmRejection, stylusDetect: g.stylusDetect, touchAsPen: g.touchAsPen })); } catch { /* ignore */ }
  }

  private loadInputSettings() {
    try {
      const j = JSON.parse(localStorage.getItem('polygons-otg-input') ?? 'null');
      if (!j) return;
      const g = this.app.gestures.settings;
      if (['auto', 'on', 'off'].includes(j.palmRejection)) { g.palmRejection = j.palmRejection; this.app.settings.palmRejection = j.palmRejection; }
      if (['auto', 'thin'].includes(j.stylusDetect)) g.stylusDetect = j.stylusDetect;
      if (typeof j.touchAsPen === 'boolean') g.touchAsPen = j.touchAsPen;
    } catch { /* ignore */ }
  }

  /** Apply a hue/tint theme to CSS and to the canvases. */
  setTheme(t: Theme, save = true) {
    this.theme = { hue: Math.round(t.hue) % 360, tint: Math.max(0, Math.min(1, t.tint)) };
    applyTheme(this.theme);
    const c = canvasColors(this.theme);
    this.app.vp.setBackground(c.viewport);
    Object.assign(this.uv.colors, { uvBg: c.uvBg, uvPaper: c.uvPaper, faceTint: c.faceTint, corner: c.corner });
    this.uv.redraw();
    if (this.tex) { this.tex.colors.bg = c.uvBg; this.tex.redraw(); }
    if (save) saveTheme(this.theme);
  }

  renderAll() {
    this.root.classList.toggle('left-handed', this.app.settings.leftHanded);
    this.root.dataset.mode = this.app.mode;
    this.viewUV.classList.toggle('hidden', this.app.mode !== 'uv');
    const layout = this.app.painter.settings.layout;
    this.viewPaint.classList.toggle('hidden', this.app.mode !== 'paint' || layout === '3d');
    this.view3d.classList.toggle('hidden', this.app.mode === 'paint' && layout === '2d');
    this.panel.classList.toggle('hidden', !this.app.settings.panelOpen);
    this.renderTop();
    this.renderRail();
    this.renderEditBar();
    this.renderPanel();
    this.renderModal();
    this.renderStatus();
    this.renderTimeline();
    requestAnimationFrame(() => { this.app.resize(); this.uv.resize(); this.tex.resize(); });
  }

  /* ================================================================ top bar */
  private lastTopKey = '';
  /** Everything the top bar shows: re-render it only when one of these changes. */
  private topKey() {
    const app = this.app, a = app.active, hs = app.history;
    return [app.mode, a?.id ?? '', a?.name ?? '', !!a?.armature, hs.canUndo, hs.canRedo, hs.undoLabel ?? '', !!app.modal, app.settings.panelOpen].join('|');
  }

  renderTop() {
    const app = this.app;
    this.lastTopKey = this.topKey();
    clear(this.topbar);
    const menuBtn = h('button', { class: 'iconbtn', tip: 'Menu', onclick: () => this.mainMenu(menuBtn) }, icon('menu'));
    const isArm = !!app.active?.armature;
    const modes = MODES.filter((m) => (isArm ? ARM_MODES.includes(m.id) : m.id !== 'pose'));
    const tabs = h('div', { class: 'tabs' }, modes.map((m) => h('button', {
      class: `tab${app.mode === m.id ? ' active' : ''}`,
      tip: `${m.label} mode`,
      onclick: () => { app.setMode(m.id); if (m.id === 'paint' && app.mode === 'paint') this.paint.ensureTexture(); },
    }, icon(m.icon, 22), h('span', { class: 'tablabel' }, m.short))));
    const undo = h('button', { class: 'iconbtn', tip: app.history.undoLabel ? `Undo ${app.history.undoLabel}` : 'Undo', disabled: !app.history.canUndo && !app.modal, onclick: () => app.undo() }, icon('undo'));
    const redo = h('button', { class: 'iconbtn', tip: 'Redo', disabled: !app.history.canRedo, onclick: () => app.redo() }, icon('redo'));
    const panel = h('button', { class: `iconbtn${app.settings.panelOpen ? ' on' : ''}`, tip: 'Properties panel', onclick: () => { app.settings.panelOpen = !app.settings.panelOpen; this.renderAll(); } }, icon('panel'));
    const objName = app.active ? h('div', { class: 'objname' }, app.active.name) : null;
    this.topbar.append(menuBtn, tabs, h('div', { class: 'spacer' }), ...(objName ? [objName] : []), undo, redo, panel);
  }

  private mainMenu(anchor: HTMLElement) {
    const app = this.app;
    showMenu(anchor, [
      { label: 'New scene', action: () => dialog('New scene', h('p', {}, 'Discard the current scene and start over?'), [{ label: 'Cancel' }, { label: 'New', primary: true, action: () => app.newScene() }]) },
      { label: 'Open project…', action: () => this.openProject() },
      { label: 'Save project', hint: '.potg', action: () => this.saveProject() },
      { separator: true, label: '' },
      { label: 'Import', submenu: () => [
        { label: 'Wavefront OBJ', action: () => this.importModel('obj') },
        { label: 'glTF / GLB', action: () => this.importModel('glb') },
        { label: 'STL', action: () => this.importModel('stl') },
      ] },
      { label: 'Export', submenu: () => [
        { label: 'Wavefront OBJ', action: () => this.exportModel('obj') },
        { label: 'glTF binary (GLB)', action: () => this.exportModel('glb') },
        { label: 'STL (3D print)', action: () => this.exportModel('stl') },
        { label: 'UV layout (texture guide)…', hint: 'PNG / SVG', action: () => this.uvLayoutDialog() },
        { label: 'Screenshot PNG', action: () => this.screenshot() },
      ] },
      { separator: true, label: '' },
      { label: 'Settings…', action: () => this.settingsDialog() },
      { label: 'Stylus & touch test…', action: () => openInputTest(this.app, () => this.saveInputSettings()) },
      { label: 'Gestures & shortcuts', action: () => this.helpDialog() },
    ], 'Polygons OTG');
  }

  private exportTargets(): SceneObject[] {
    const app = this.app;
    const sel = app.selectedObjects();
    // with nothing selected, wireframe helpers (boolean cutters) stay out of the file
    return sel.length ? sel : app.scene.objects.filter((o) => o.visible && o.display !== 'wire');
  }

  private async saveProject() {
    this.app.confirmModal();
    // texture layers travel inside the project as PNG data URLs
    const layerPNG: Record<string, string> = {};
    for (const d of this.app.scene.usedImages()) for (const l of d.layers) layerPNG[l.id] = encodePNG(l.data, d.width, d.height);
    await saveFile(`scene_${stamp()}.potg`, 'application/json', serializeProject(this.app.scene, layerPNG));
    if (!isAndroidApp()) toast('Project saved');
  }

  private async openProject() {
    const f = await openFile('.potg,.json,application/json');
    if (!f) return;
    try {
      const json = JSON.parse(await f.text());
      const px = new Map<string, Uint8ClampedArray>();
      for (const [id, url] of Object.entries((json.layerPNG ?? {}) as Record<string, string>)) {
        try { px.set(id, (await decodeImage(url)).data); } catch { /* missing layer becomes transparent */ }
      }
      this.app.loadProject(json, (id) => px.get(id));
      toast(`Opened ${f.name}`);
    } catch (e) { toast(`Could not open: ${(e as Error).message}`); }
  }

  private async importModel(kind: 'obj' | 'glb' | 'stl') {
    const app = this.app;
    const f = await openFile(kind === 'obj' ? '.obj' : kind === 'stl' ? '.stl' : '.glb,.gltf');
    if (!f) return;
    try {
      app.setMode('object');
      app.record('Import');
      const base = f.name.replace(/\.[^.]+$/, '');
      let added = 0;
      if (kind === 'obj') {
        for (const r of importOBJ(await f.text())) { app.scene.add(new SceneObject(app.scene.uniqueName(r.name || base), r.mesh)); added++; }
      } else if (kind === 'stl') {
        app.scene.add(new SceneObject(app.scene.uniqueName(base), importSTL(await f.arrayBuffer()))); added++;
      } else {
        const data = f.name.endsWith('.gltf') ? await f.text() : await f.arrayBuffer();
        for (const r of await importGLTF(data)) {
          const o = new SceneObject(app.scene.uniqueName(r.name || base), r.mesh);
          o.position = r.position; o.rotation = r.rotation; o.scale = r.scale;
          if (r.texture) o.material.texture = r.texture;
          if (r.color) o.material.color = r.color;
          app.scene.add(o); added++;
        }
      }
      app.changed();
      app.frameSelected();
      toast(`Imported ${added} object${added === 1 ? '' : 's'}`);
    } catch (e) {
      app.history.cancelLast();
      toast(`Import failed: ${(e as Error).message}`);
    }
  }

  private async exportModel(kind: 'obj' | 'glb' | 'stl', checked = false) {
    const objs = this.exportTargets();
    if (!objs.length) { toast('Nothing to export'); return; }
    this.app.confirmModal();
    if (!checked) {
      const { warnings, notes } = exportCheck(kind, objs, this.app.scene);
      if (warnings.length) {
        const body = h('div', {},
          h('ul', { class: 'warnlist' }, warnings.map((w) => h('li', {}, w)), notes.map((n) => h('li', { class: 'info' }, n))));
        dialog(`Export ${kind.toUpperCase()}: check before saving`, body, [{ label: 'Cancel' }, { label: 'Export anyway', primary: true, action: () => this.exportModel(kind, true) }]);
        return;
      }
      if (notes.length) toast(notes[0]);
    }
    const name = objs.length === 1 ? objs[0].name : 'scene';
    try {
      if (kind === 'obj') await saveFile(`${name}.obj`, 'text/plain', exportOBJ(objs, true, this.app.scene));
      else if (kind === 'stl') await saveFile(`${name}.stl`, 'model/stl', exportSTL(objs, this.app.scene));
      else await saveFile(`${name}.glb`, 'model/gltf-binary', await exportGLB(objs, (o) => {
        const d = this.app.scene.imageOf(o);
        if (d) return this.app.painter.store.texture(d);
        return o.material.texture ? this.app.vp.getTexture(o.material.texture) : null;
      }, this.app.scene));
      if (!isAndroidApp()) toast(`Exported ${name}.${kind}`);
    } catch (e) { toast(`Export failed: ${(e as Error).message}`); }
  }

  /** Options dialog with a live preview for the UV layout image. */
  private uvLayoutDialog() {
    const app = this.app;
    app.confirmModal();
    const objs = (app.isEditLike && app.active ? [app.active] : this.exportTargets()).filter((o) => !o.armature && o.mesh.faces.length);
    if (!objs.length) { toast('Select a mesh with faces'); return; }
    let o: UVLayoutOptions = defaultLayoutOptions();
    try { o = { ...o, ...JSON.parse(localStorage.getItem('polygons-otg-uvlayout') ?? '{}') }; } catch { /* ignore */ }
    const preview = h('canvas', { class: 'uvl-preview' }) as HTMLCanvasElement;
    const px = 260, dpr = Math.min(2, window.devicePixelRatio || 1);
    preview.width = preview.height = Math.round(px * dpr);
    const draw = () => drawUVLayout(preview.getContext('2d')!, objs, { ...o, lineWidth: o.lineWidth * Math.max(1, 1024 / o.size) * 0.6 }, preview.width);
    const controls = h('div', {});
    const seg = <T extends string | number>(label: string, opts: [T, string][], get: () => T, set: (v: T) => void) => {
      const box = h('div', { class: 'seg' });
      const paint = () => { clear(box); box.append(...opts.map(([v, l]) => h('button', { class: `segbtn${get() === v ? ' on' : ''}`, onclick: () => { set(v); paint(); draw(); } }, l))); };
      paint();
      return h('div', { class: 'row' }, h('span', { class: 'vlabel' }, label), box);
    };
    const check = (label: string, get: () => boolean, set: (v: boolean) => void) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: get(), onchange: (e: Event) => { set((e.target as HTMLInputElement).checked); draw(); } }), label);
    const opacity = h('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(o.fillOpacity) }) as HTMLInputElement;
    opacity.addEventListener('input', () => { o.fillOpacity = +opacity.value; draw(); });
    controls.append(
      seg('Size', [[512, '512'], [1024, '1K'], [2048, '2K'], [4096, '4K']], () => o.size, (v) => (o.size = v)),
      seg('Format', [['png', 'PNG'], ['svg', 'SVG']], () => o.format, (v) => (o.format = v)),
      seg('Back', [['transparent', 'None'], ['white', 'White'], ['black', 'Black']], () => o.background, (v) => (o.background = v)),
      seg('Lines', [['#000000', 'Black'], ['#ffffff', 'White'], ['#7f7f7f', 'Grey']], () => o.lineColor, (v) => (o.lineColor = v)),
      seg('Width', [[1, 'Thin'], [2, 'Normal'], [4, 'Bold']], () => o.lineWidth, (v) => (o.lineWidth = v)),
      seg('Fill', [['none', 'None'], ['grey', 'Grey'], ['islands', 'Islands']], () => o.fill, (v) => (o.fill = v)),
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Opacity'), opacity),
      check('Seams in red', () => o.seams, (v) => (o.seams = v)),
      check('Grid and 0–1 border', () => o.grid, (v) => (o.grid = v)),
    );
    const { warnings, notes } = uvLayoutCheck(objs);
    const checks = warnings.length || notes.length ? h('ul', { class: 'warnlist' }, warnings.map((w) => h('li', {}, w)), notes.map((n) => h('li', { class: 'info' }, n))) : null;
    const body = h('div', { class: 'settings uvl' },
      h('div', { class: 'uvl-top' }, preview, controls),
      h('p', { class: 'note' }, 'The image is the 0–1 UV square (top = V 1), the same way the texture is mapped. Paint on a layer under it, then hide it.'),
      checks);
    draw();
    const name = objs.length === 1 ? objs[0].name : 'scene';
    dialog(`UV layout · ${objs.map((x) => x.name).join(', ')}`, body, [
      { label: 'Cancel' },
      { label: 'Export', primary: true, action: async () => {
        try { localStorage.setItem('polygons-otg-uvlayout', JSON.stringify(o)); } catch { /* ignore */ }
        try {
          if (o.format === 'svg') await saveFile(`${name}_uv.svg`, 'image/svg+xml', uvLayoutSVG(objs, o));
          else await saveFile(`${name}_uv.png`, 'image/png', await uvLayoutPNG(objs, o));
          if (!isAndroidApp()) toast(`Exported ${name}_uv.${o.format}`);
        } catch (e) { toast(`Export failed: ${(e as Error).message}`); }
      } },
    ]);
  }

  private async screenshot() {
    const url = this.app.vp.snapshotPNG();
    const blob = await (await fetch(url)).blob();
    await saveFile(`render_${stamp()}.png`, 'image/png', blob);
  }

  /* ================================================================ left rail */
  /** Icon tool button; `name` is the friendly name shown on long-press. */
  /** Rail button. `toggle` marks an on/off switch (drawn differently from the active tool of a group). */
  btn(iconName: string, name: string, action: () => void, opts: { active?: boolean; cls?: string; disabled?: boolean; toggle?: boolean } = {}) {
    const b = h('button', { class: `tool${opts.active ? ' active' : ''}${opts.toggle ? ' toggle' : ''}${opts.cls ? ' ' + opts.cls : ''}`, tip: name, disabled: opts.disabled, onclick: action }, icon(iconName, 24));
    if (opts.toggle) b.setAttribute('aria-pressed', String(!!opts.active));
    return b;
  }
  group(...items: (HTMLElement | null)[]) {
    return h('div', { class: 'rail-group' }, ...items);
  }
  menuBtn(iconName: string, name: string, items: () => MenuItem[], cls = '') {
    const b: HTMLButtonElement = h('button', { class: `tool more ${cls}`, tip: name, onclick: () => showMenu(b, items(), name) }, icon(iconName, 24));
    return b;
  }

  /** Object-mode boolean & CAD helpers. Active object = the one being cut; other selected objects = cutters. */
  private booleanItems(): MenuItem[] {
    const app = this.app;
    const a = app.active;
    const n = app.boolOperands().length;
    const ready = !!a && !a.armature && n > 0;
    const hint = ready ? `${a!.name} ⟵ ${n} object${n > 1 ? 's' : ''}` : 'select cutters, then target';
    const apply = (op: 'union' | 'difference' | 'intersect') => (): MenuItem[] => [
      { label: 'Delete cutters', action: () => app.booleanObjects(op, 'delete') },
      { label: 'Keep cutters as wireframe', action: () => app.booleanObjects(op, 'wire') },
      { label: 'Hide cutters', action: () => app.booleanObjects(op, 'hide') },
    ];
    return [
      { label: 'Difference (minus)', hint, disabled: !ready, action: () => app.booleanObjects('difference'), submenu: ready ? apply('difference') : undefined },
      { label: 'Union (add)', hint, disabled: !ready, action: () => app.booleanObjects('union'), submenu: ready ? apply('union') : undefined },
      { label: 'Intersect (common)', hint, disabled: !ready, action: () => app.booleanObjects('intersect'), submenu: ready ? apply('intersect') : undefined },
      { separator: true, label: '' },
      { label: 'Live boolean (modifier)', hint: 'stays editable', disabled: !a || !!a.armature, submenu: () => [
        { label: 'Difference', action: () => app.addBooleanModifier('difference') },
        { label: 'Union', action: () => app.addBooleanModifier('union') },
        { label: 'Intersect', action: () => app.addBooleanModifier('intersect') },
      ] },
      { separator: true, label: '' },
      { label: 'Slice', hint: 'cut with an axis plane', disabled: !a || !!a.armature, action: () => app.sliceObject() },
      { label: 'Separate parts', hint: 'one object per piece', action: () => app.separateParts() },
      { label: 'Measure', hint: 'size · area · volume', disabled: !a || !!a.armature, action: () => app.measure() },
      { label: 'Display as wireframe', checked: a?.display === 'wire', disabled: !a || !!a.armature, action: () => a && app.setObjectDisplay(a, a.display === 'wire' ? 'solid' : 'wire') },
    ];
  }

  private remeshItems(): MenuItem[] {
    const app = this.app;
    return [
      { label: 'Voxel remesh', hint: 'even quads, closes holes', action: () => app.remeshOp('voxel') },
      { label: 'Isotropic remesh', hint: 'even triangles', action: () => app.remeshOp('isotropic') },
      { label: 'Blocks remesh', hint: 'voxel-art cubes', action: () => app.remeshOp('blocks') },
      { separator: true, label: '' },
      { label: 'Decimate: collapse', hint: 'reduce by ratio', action: () => app.decimateOp('collapse') },
      { label: 'Decimate: un-subdivide', hint: 'quad grids', action: () => app.decimateOp('unsubdivide') },
      { label: 'Decimate: planar', hint: 'merge flat areas', action: () => app.decimateOp('planar') },
    ];
  }

  renderRail() {
    this.renderRailTools();
    // the rail scrolls when its tools don't fit (phones, landscape): say so, and let a tap page down
    const more = h('button', { class: 'railmore hidden', tip: 'More tools below', onclick: () => this.rail.scrollBy({ top: this.rail.clientHeight * 0.7, behavior: 'smooth' }) }, '▾');
    this.rail.append(more);
    const update = () => more.classList.toggle('hidden', this.rail.scrollTop + this.rail.clientHeight >= this.rail.scrollHeight - 8);
    this.rail.onscroll = update;
    requestAnimationFrame(update);
  }

  private renderRailTools() {
    const app = this.app;
    clear(this.rail);
    const T = (kind: 'move' | 'rotate' | 'scale') => () => app.startTransform(kind, 'button');
    const mode = app.mode;
    const transforms = () => this.group(this.btn('move', 'Move', T('move')), this.btn('rotate', 'Rotate', T('rotate')), this.btn('scale', 'Scale', T('scale')));
    if (mode === 'object') {
      this.rail.append(
        this.group(
          this.menuBtn('add', 'Add', () => [
            ...PRIMITIVES.map((p) => ({ label: p.label, action: () => app.addPrimitive(p.type) })),
            { separator: true, label: '' },
            { label: 'Reference image…', hint: 'image plane', action: () => this.addReference() },
            { label: 'Armature', hint: 'single bone', action: () => app.addArmature() },
          ]),
          this.menuBtn('rig', 'Rig', () => this.rigItems()),
          this.btn('drawShape', 'Draw a shape & extrude it', () => app.setShapeTool(!app.shapeTool), { active: app.shapeTool, toggle: true }),
        ),
        transforms(),
        this.group(
          this.btn('duplicate', 'Duplicate', () => app.duplicateObjects()),
          this.btn('join', 'Join into active', () => app.joinObjects()),
          this.btn('trash', 'Delete', () => app.deleteObjects(), { cls: 'danger' }),
        ),
        this.group(
          this.menuBtn('boolean', 'Boolean / CAD', () => this.booleanItems()),
          this.btn('slice', 'Slice with a plane', () => app.sliceObject()),
        ),
        this.group(
          this.menuBtn('shading', 'Shading', () => [{ label: 'Flat', action: () => app.setShading(false) }, { label: 'Smooth', action: () => app.setShading(true) }]),
          this.menuBtn('apply', 'Apply transform', () => [
            { label: 'All transforms', action: () => app.applyTransform('all') },
            { label: 'Rotation & scale', action: () => app.applyTransform('rotscale') },
            { label: 'Location', action: () => app.applyTransform('location') },
          ]),
          this.menuBtn('remesh', 'Remesh / decimate', () => this.remeshItems()),
          this.menuBtn('origin', 'Set origin', () => [
            { label: 'To geometry centre', action: () => app.setOrigin('geometry') },
            { label: 'To geometry bottom', action: () => app.setOrigin('bottom') },
            { label: 'To view centre', action: () => app.setOrigin('cursor') },
          ]),
        ),
      );
    } else if (mode === 'edit' && app.active?.armature) {
      this.rail.append(
        transforms(),
        this.group(
          this.btn('boneExtrude', 'Extrude bone from joint (E)', () => app.extrudeBone()),
          this.btn('boneAdd', 'Add bone', () => app.addBone()),
          this.btn('subdivide', 'Subdivide bone', () => app.subdivideBones()),
          this.btn('symmetrize', 'Symmetrize +X → −X (.L → .R)', () => app.symmetrizeBones()),
          this.btn('trash', 'Delete bones (X)', () => app.deleteBonesOp(), { cls: 'danger' }),
        ),
        this.group(
          this.menuBtn('selectMenu', 'Select', () => [
            { label: 'All / none', hint: 'A', action: () => app.selectAll() },
            { label: 'Invert', action: () => app.selectInvert() },
            { label: 'Linked', hint: 'L', action: () => app.selectLinked() },
            { label: 'Grow', action: () => app.selectGrow() },
          ]),
        ),
      );
    } else if (mode === 'pose') {
      this.rail.append(
        this.group(this.btn('rotate', 'Rotate bones (R)', T('rotate')), this.btn('move', 'Move bones (G)', T('move')), this.btn('scale', 'Scale bones (S)', T('scale'))),
        this.group(
          this.btn('clearPose', 'Clear selected bones (Alt+R)', () => app.clearPose()),
          this.menuBtn('selectMenu', 'Select', () => [{ label: 'All / none', hint: 'A', action: () => app.selectAll() }, { label: 'None', action: () => app.selectNone() }]),
          this.menuBtn('rig', 'Pose', () => [
            { label: 'Clear selected bones', hint: 'Alt+R', action: () => app.clearPose() },
            { label: 'Clear whole pose (rest)', action: () => app.clearPose(true) },
            { separator: true, label: '' },
            { label: 'Copy pose', hint: 'Ctrl+C', action: () => app.copyPose() },
            { label: 'Paste pose', hint: 'Ctrl+V', action: () => app.pastePose(false) },
            { label: 'Paste flipped', hint: 'Ctrl+Shift+V', action: () => app.pastePose(true) },
            { label: 'Select mirror bones', hint: 'Shift+M', action: () => app.selectMirrorBones(true) },
            { label: 'Key whole rig', hint: 'Shift+K', action: () => app.keyWholeRig() },
          ]),
        ),
        this.group(
          this.btn('symmetrize', app.armObj?.armature?.mirrorPose ? 'Mirror posing: on' : 'Mirror posing: off', () => app.setMirrorPose(!app.armObj?.armature?.mirrorPose), { active: !!app.armObj?.armature?.mirrorPose, toggle: true }),
          this.menuBtn('film', 'Animation presets', () => {
            const arm = app.armObj?.armature;
            return arm ? presetsFor(arm).map((p) => ({ label: p.label, hint: p.hint, action: () => app.applyAnimPreset(p.id) })) : [];
          }),
        ),
      );
    } else if (mode === 'weight') {
      const w = app.wbrush;
      this.rail.append(
        this.group(...WEIGHT_TOOLS.map((t) => this.btn(t.icon, `${t.label} — ${t.hint}`, () => { w.tool = t.tool; this.renderRail(); this.renderEditBar(); }, { active: w.tool === t.tool }))),
        this.group(
          this.btn('mirror', 'X symmetry (.L ↔ .R)', () => { w.symmetryX = !w.symmetryX; this.renderRail(); }, { active: w.symmetryX, toggle: true }),
          this.btn('autoWeights', 'Automatic weights (replaces all)', () => app.autoWeightsActive()),
          this.menuBtn('tools', 'Weight tools', () => [
            { label: 'Automatic weights', hint: 'from bones', action: () => app.autoWeightsActive() },
            { label: 'Assign Edit-mode selection', hint: 'weight 1', action: () => app.assignSelection(1) },
            { label: 'Remove Edit-mode selection', action: () => app.assignSelection(0) },
            { label: 'Mirror weights +X → −X', action: () => app.mirrorWeights() },
            { label: 'Normalize (max 4 bones)', hint: 'as exported', action: () => app.normalizeWeights() },
            { label: 'Clear this group', action: () => app.clearWeightGroup() },
          ]),
          this.groupPicker(),
        ),
      );
    } else if (mode === 'edit' || mode === 'uv') {
      if (mode === 'uv') this.rail.append(...this.uvRail());
      this.rail.append(
        transforms(),
        this.group(
          this.btn('extrude', 'Extrude (E)', () => app.extrude()),
          this.btn('inset', 'Inset faces (I)', () => app.inset()),
          this.btn('loopcut', 'Loop cut — tap an edge', () => app.setTool(app.tool === 'loopcut' ? 'select' : 'loopcut'), { active: app.tool === 'loopcut' }),
          this.btn('subdivide', 'Subdivide', () => app.subdivide()),
          this.btn('bevel', 'Bevel (Ctrl+B)', () => app.bevel()),
          this.btn('knife', 'Knife — drag a cut line (K)', () => app.setTool(app.tool === 'knife' ? 'select' : 'knife'), { active: app.tool === 'knife' }),
        ),
        this.group(
          this.btn('connect', 'Connect vertices (J)', () => app.connect()),
          this.btn('merge', 'Merge at centre (M)', () => app.merge()),
          this.btn('fill', 'Fill face / edge (F)', () => app.fill()),
          this.btn('bridge', 'Bridge edge loops', () => app.bridge()),
          this.menuBtn('deleteMenu', 'Delete', () => [
            { label: 'Vertices', action: () => app.deleteElements('vert') },
            { label: 'Edges', action: () => app.deleteElements('edge') },
            { label: 'Faces', action: () => app.deleteElements('face') },
            { label: 'Only faces (keep edges)', action: () => app.deleteElements('onlyfaces') },
            { label: 'Dissolve faces', action: () => app.deleteElements('dissolve') },
          ]),
        ),
        this.group(
          this.menuBtn('selectMenu', 'Select', () => [
            { label: 'All / none', hint: 'A', action: () => app.selectAll() },
            { label: 'Invert', action: () => app.selectInvert() },
            { label: 'Linked', hint: 'L', action: () => app.selectLinked() },
            { label: 'Grow', action: () => app.selectGrow() },
            { label: 'Shrink', action: () => app.selectShrink() },
            { label: 'Edge loop', action: () => app.selectLoop() },
            { label: 'Edge ring', action: () => app.selectRing() },
          ]),
          this.menuBtn('meshMenu', 'Mesh tools', () => [
            { label: 'Bevel edges', hint: 'Ctrl+B', action: () => app.bevel(false) },
            { label: 'Bevel vertices', hint: 'Ctrl+Shift+B', action: () => app.bevel(true) },
            { separator: true, label: '' },
            { label: 'Duplicate', action: () => app.duplicateElements() },
            { label: 'Separate to object', action: () => app.separate() },
            { label: 'Boolean with selection', hint: 'selected faces = cutter', submenu: () => [
              { label: 'Difference', hint: 'rest − selected', action: () => app.editBoolean('difference') },
              { label: 'Union', action: () => app.editBoolean('union') },
              { label: 'Intersect', action: () => app.editBoolean('intersect') },
            ] },
            { label: 'Slice', hint: 'cut with an axis plane', action: () => app.sliceObject() },
            { label: 'Split (disconnect)', action: () => app.splitSel() },
            { label: 'Smooth vertices', action: () => app.smooth() },
            { label: 'Spin (lathe)', hint: 'sweep edges around an axis', action: () => app.spin() },
            { label: 'Poke faces', action: () => app.poke() },
            { label: 'Shrink / fatten', hint: 'Alt+S', action: () => app.shrinkFatten() },
            { label: 'Randomize', action: () => app.randomize() },
            { label: 'Merge by distance', action: () => app.mergeByDistance() },
            { label: 'Triangulate', action: () => app.triangulate() },
            { label: 'Flip normals', action: () => app.flipNormals() },
            { label: 'Recalculate normals', action: () => app.recalcNormals() },
            { label: 'Snap to X = 0', action: () => app.snapCenterX() },
            { label: 'Remesh / decimate', submenu: () => this.remeshItems() },
            { separator: true, label: '' },
            { label: 'Add primitive', submenu: () => PRIMITIVES.map((p) => ({ label: p.label, action: () => app.addPrimitive(p.type) })) },
          ]),
          this.menuBtn('seams', 'Seams', () => [
            { label: 'Mark seam', action: () => app.markSeam(true) },
            { label: 'Clear seam', action: () => app.markSeam(false) },
            { label: 'Seams from UV islands', action: () => app.uvSeamsFromIslands() },
            { separator: true, label: '' },
            { label: 'Live unwrap', hint: 're-unwrap on seam edits', checked: app.settings.liveUnwrap, action: () => { app.setLiveUnwrap(!app.settings.liveUnwrap); this.renderRail(); } },
          ]),
          mode === 'edit' ? this.btn('unwrap', 'Unwrap UVs (U)', () => app.uvUnwrap()) : null,
        ),
      );
    } else if (mode === 'paint') {
      this.rail.append(...this.paint.rail());
    } else if (mode === 'sculpt') {
      const b = app.brush;
      this.rail.append(
        this.group(...BRUSHES.map((br) => this.btn(BRUSH_ICONS[br.type], `${br.label} brush`, () => { b.type = br.type; this.renderRail(); this.renderPanel(); }, { active: b.type === br.type }))),
        this.group(
          this.btn(b.invert ? 'brushSub' : 'brushAdd', b.invert ? 'Subtract (tap for add)' : 'Add (tap for subtract)', () => { b.invert = !b.invert; this.renderRail(); app.vp.requestRender(); }, { active: b.invert, toggle: true }),
          this.btn('mirror', 'X symmetry', () => { b.symmetryX = !b.symmetryX; this.renderRail(); }, { active: b.symmetryX, toggle: true }),
        ),
        this.group(
          this.btn('dyntopo', b.dyntopo ? 'Dynamic topology: on (adds detail)' : 'Dynamic topology: off', () => { b.dyntopo = !b.dyntopo; this.renderRail(); this.renderEditBar(); this.renderPanel(); }, { active: b.dyntopo, toggle: true }),
          this.btn('subdivide', 'Subdivide whole mesh', () => app.subdivideForSculpt(1)),
          this.menuBtn('remesh', 'Remesh / decimate', () => this.remeshItems()),
          this.btn('shading', app.active?.smooth ? 'Shade flat' : 'Shade smooth', () => { app.setShading(!app.active?.smooth); this.renderRail(); }, { active: !!app.active?.smooth, toggle: true }),
        ),
      );
    }
  }

  private rigItems(): MenuItem[] {
    const app = this.app;
    const arms = app.armatures();
    const meshSel = app.selectedObjects().filter((o) => !o.armature && o.mesh.verts.length).length;
    const items: MenuItem[] = [
      { label: 'Auto-rig…', hint: meshSel ? `fit + bind ${meshSel} mesh${meshSel > 1 ? 'es' : ''}` : 'premade rigs', action: () => this.autoRigDialog() },
      { label: 'Premade rig', submenu: () => RIG_TEMPLATES.map((t) => ({ label: t.label, hint: t.hint, action: () => app.addRigTemplate(t.id, { fingers: false, controls: true, bind: false, fit: meshSel > 0 }) })) },
      { label: 'Empty armature', hint: 'one bone', action: () => app.addArmature() },
    ];
    if (app.armObj) {
      items.push({ separator: true, label: '' });
      items.push({ label: 'Generate controls', hint: 'root + IK for Arm / Leg bones', action: () => app.generateRigControls() });
      if (app.armObj.armature!.bones.some((b) => b.gen)) items.push({ label: 'Remove controls', action: () => app.removeRigControls() });
    }
    if (arms.length) {
      items.push({ separator: true, label: '' });
      for (const a of arms.slice(0, 6)) {
        items.push({ label: `Bind to ${a.name}`, hint: 'automatic weights', action: () => app.bindToArmature(true, a.id) });
        items.push({ label: `Bind to ${a.name}`, hint: 'empty groups', action: () => app.bindToArmature(false, a.id) });
      }
      items.push({ label: 'Unbind selected', action: () => app.unbind() });
    }
    return items;
  }

  /** Pick a premade rig; with meshes selected it is fitted, given controls and bound in one go. */
  autoRigDialog() {
    const app = this.app;
    const meshes = app.selectedObjects().filter((o) => !o.armature && o.mesh.verts.length);
    let tpl: TemplateId = 'human';
    const opt = { fingers: false, segments: 8, controls: true, bind: true, fit: true };
    const body = h('div', { class: 'settings' });
    const draw = () => {
      clear(body);
      const grid = h('div', { class: 'tplgrid' }, RIG_TEMPLATES.map((t) => h('button', { class: `tplbtn${t.id === tpl ? ' on' : ''}`, onclick: () => { tpl = t.id; draw(); } }, h('b', {}, t.label), h('span', {}, t.hint))));
      const check = (label: string, key: 'fingers' | 'controls' | 'bind' | 'fit', disabled = false) =>
        h('label', { class: `check${disabled ? ' disabled' : ''}` }, h('input', { type: 'checkbox', checked: opt[key] && !disabled, disabled, onchange: (e: Event) => { opt[key] = (e.target as HTMLInputElement).checked; } }), label);
      const chain = tpl === 'snake' || tpl === 'tentacle';
      const segs = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(opt.segments) }) as HTMLInputElement;
      segs.addEventListener('change', () => { const v = parseInt(segs.value, 10); if (v > 0) opt.segments = Math.min(64, v); });
      body.append(...([
        h('h4', {}, 'Rig'), grid,
        h('h4', {}, 'Options'),
        tpl === 'human' ? check('Fingers and thumbs (3 bones each)', 'fingers') : null,
        chain ? h('div', { class: 'row' }, h('span', { class: 'vlabel wide' }, 'Bones in the chain'), segs) : null,
        check('Generate IK controls (hands, feet, poles, root)', 'controls', tpl === 'snake' || tpl === 'tentacle'),
        check(meshes.length ? `Fit to the selected mesh${meshes.length > 1 ? 'es' : ''} (${meshes.map((m) => m.name).join(', ').slice(0, 40)})` : 'Fit to a mesh (select one first)', 'fit', !meshes.length),
        check('Bind with automatic weights', 'bind', !meshes.length),
        h('div', { class: 'note' }, meshes.length
          ? 'The figure should stand on the ground facing +Z (front view), with its left on +X. T-pose and A-pose arms are detected. Adjust joints in Edit mode afterwards and run Rig → Generate controls again.'
          : 'Tip: select your character first and the rig is sized, placed and bound to it automatically.'),
      ] as (Node | null)[]).filter((n): n is Node => !!n));
    };
    draw();
    dialog('Auto-rig', body, [{ label: 'Cancel' }, { label: meshes.length && opt.bind ? 'Rig it' : 'Add rig', primary: true, action: () => {
      const chain = tpl === 'snake' || tpl === 'tentacle';
      app.addRigTemplate(tpl, { fingers: opt.fingers, segments: opt.segments, controls: opt.controls && !chain, bind: opt.bind && meshes.length > 0, fit: opt.fit && meshes.length > 0 });
    } }]);
  }

  /** Pose mode: IK/FK switches, mirror posing, pose clipboard and animation presets. */
  private rigControlsSection(o: SceneObject) {
    const app = this.app, arm = o.armature!;
    const out = h('section', { class: 'psec' }, h('h3', {}, 'Rig controls'));
    const limbs = app.limbs();
    if (limbs.length) {
      for (const l of limbs) {
        out.append(h('div', { class: 'row seg' }, h('span', { class: 'vlabel wide' }, l.label.replace(/ \(.*\)$/, '')),
          h('button', { class: `segbtn${l.ik ? ' on' : ''}`, tip: 'Inverse kinematics: move the hand / foot control', onclick: () => { if (!l.ik) app.setLimbIK(l, true); } }, 'IK'),
          h('button', { class: `segbtn${!l.ik ? ' on' : ''}`, tip: 'Forward kinematics: rotate each bone', onclick: () => { if (l.ik) app.setLimbIK(l, false); } }, 'FK')));
      }
      out.append(h('div', { class: 'note' }, 'Switching snaps, so the pose stays put.'));
    } else if (!arm.bones.some((b) => b.gen)) {
      out.append(h('div', { class: 'note' }, 'No IK controls yet.'), h('div', { class: 'row' }, h('button', { class: 'tiny', onclick: () => app.generateRigControls() }, 'Generate controls')));
    }
    out.append(
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!arm.mirrorPose, onchange: (e: Event) => app.setMirrorPose((e.target as HTMLInputElement).checked) }), 'Mirror posing (.L ↔ .R)'),
      h('div', { class: 'row wrap' },
        h('button', { class: 'tiny', tip: 'Ctrl+C', onclick: () => app.copyPose() }, 'Copy pose'),
        h('button', { class: 'tiny', tip: 'Ctrl+V', onclick: () => app.pastePose(false) }, 'Paste'),
        h('button', { class: 'tiny', tip: 'Ctrl+Shift+V — left becomes right', onclick: () => app.pastePose(true) }, 'Paste flipped'),
        h('button', { class: 'tiny', tip: 'Shift+M', onclick: () => app.selectMirrorBones(true) }, 'Select mirror'),
        h('button', { class: 'tiny', tip: 'Shift+K', onclick: () => app.keyWholeRig() }, 'Key whole rig')),
    );
    const presets = presetsFor(arm);
    if (presets.length) {
      out.append(h('h3', {}, 'Animation presets'),
        h('div', { class: 'row wrap' }, presets.map((p) => h('button', { class: 'tiny', tip: p.hint, onclick: () => app.applyAnimPreset(p.id) }, p.label))),
        h('div', { class: 'note' }, 'Each preset becomes a new action you can edit: pose bones and key them (I).'));
    }
    return out;
  }

  /** Rail button showing the painted vertex group; opens a list of bones. */
  private groupPicker() {
    const app = this.app;
    const b: HTMLButtonElement = h('button', { class: 'tool more', tip: `Painting: ${app.weightGroup ?? 'no group'}`, onclick: () => showMenu(b, app.weightGroups().map((g) => ({ label: g, checked: g === app.weightGroup, action: () => { app.setWeightGroup(g); } })), 'Bone / group') }, icon('bone', 24));
    return b;
  }

  private uvRail(): HTMLElement[] {
    const app = this.app, uv = this.uv;
    return [
      this.group(
        this.btn('unwrap', 'Unwrap (seams)', () => app.uvUnwrap(), { cls: 'uvtool' }),
        this.btn('smartUV', 'Smart UV project', () => app.uvSmart(), { cls: 'uvtool' }),
        this.menuBtn('project', 'Project', () => [
          { label: 'From view', action: () => app.uvProject('view') },
          { label: 'Cube', action: () => app.uvProject('cube') },
          { label: 'Cylinder', action: () => app.uvProject('cylinder') },
          { label: 'Sphere', action: () => app.uvProject('sphere') },
        ], 'uvtool'),
        this.btn('pack', 'Pack islands', () => app.uvPack(), { cls: 'uvtool' }),
      ),
      this.group(
        this.btn('pin', 'Pin selected UVs — unwrap keeps them in place', () => uv.pinSelected(true), { cls: 'uvtool' }),
        this.btn('unpin', 'Unpin selected UVs', () => uv.pinSelected(false), { cls: 'uvtool' }),
        this.btn('liveUnwrap', app.settings.liveUnwrap ? 'Live unwrap: on — dragging pins and editing seams re-solve islands' : 'Live unwrap: off', () => app.setLiveUnwrap(!app.settings.liveUnwrap), { cls: 'uvtool', active: app.settings.liveUnwrap, toggle: true }),
        this.menuBtn('stretch', `Stretch display: ${uv.stretch}`, () => ([['off', 'Off'], ['angle', 'Angle (shape distortion)'], ['area', 'Area (relative size)']] as const).map(([v, l]) => ({ label: l, checked: uv.stretch === v, action: () => { uv.stretch = v; uv.redraw(); this.renderRail(); } })), `uvtool${uv.stretch !== 'off' ? ' active' : ''}`),
      ),
      this.group(
        this.btn('move', 'Grab UVs', () => uv.start('move'), { cls: 'uvtool' }),
        this.btn('rotate', 'Rotate UVs', () => uv.start('rotate'), { cls: 'uvtool' }),
        this.btn('scale', 'Scale UVs', () => uv.start('scale'), { cls: 'uvtool' }),
        this.menuBtn('tools', 'UV tools', () => [
          { label: 'Select all / none', action: () => uv.selectAll() },
          { label: 'Select islands', action: () => uv.selectLinked() },
          { label: 'Select pinned', action: () => uv.selectPinned() },
          { separator: true, label: '' },
          { label: 'Flip horizontally', action: () => uv.op('flipU') },
          { label: 'Flip vertically', action: () => uv.op('flipV') },
          { label: 'Rotate 90°', action: () => uv.op('rot90') },
          { label: 'Weld / stitch to average', action: () => uv.op('weld') },
          { label: 'Align horizontally', action: () => uv.op('alignV') },
          { label: 'Align vertically', action: () => uv.op('alignU') },
          { label: 'Fit to 0–1', action: () => uv.op('fitBounds') },
          { separator: true, label: '' },
          { label: 'Frame UV view', action: () => uv.fit() },
        ], 'uvtool'),
        this.menuBtn('image', 'Image & texture', () => [
          { label: 'Load texture…', action: () => this.loadTexture() },
          { label: 'Remove texture', action: () => this.setTexture(null), disabled: !app.active?.material.texture },
          { label: 'Checker preview', checked: app.vp.settings.checker, action: () => { app.vp.settings.checker = !app.vp.settings.checker; app.changed(); this.renderRail(); } },
          { label: 'Export UV layout (texture guide)…', action: () => this.uvLayoutDialog() },
        ], 'uvtool'),
      ),
    ];
  }

  /* ================================================================ edit bar (floating chips) */
  renderEditBar() {
    const app = this.app;
    clear(this.editBar);
    const chip = (iconName: string, on: boolean, action: () => void, name: string) =>
      h('button', { class: `chip${on ? ' on' : ''}`, tip: name, onclick: action }, icon(iconName, 20));
    const sep = () => h('span', { class: 'chip-sep' });
    const edit = app.isEditLike;
    const armEdit = edit && !!app.active?.armature;
    const items: Node[] = [];
    if (app.mode === 'paint') {
      items.push(...this.paint.editBar());
      const tapP = app.gestures.settings.touchAsPen;
      items.push(h('button', { class: `chip${tapP ? ' on' : ''}`, tip: tapP ? 'Touch acts like a pen: ON' : 'Touch acts like a pen: OFF', onclick: () => { app.gestures.settings.touchAsPen = !tapP; this.saveInputSettings(); this.renderEditBar(); this.renderStatus(); } }, icon('touchPen', 20)));
      this.editBar.append(...items);
      return;
    }
    if (app.mode === 'object' && app.shapeTool) {
      const kinds: [ShapeKind, string, string][] = [['pencil', 'pPencil', 'Pencil: sketch freely, then extrude'], ['poly', 'shapePoly', 'Polygon shape'], ['rect', 'shapeRect', 'Rectangle shape'], ['circle', 'shapeCircle', 'Circle shape']];
      for (const [k, ic, t] of kinds) items.push(chip(ic, app.shapeOpts.kind === k, () => app.setShapeKind(k), t));
      items.push(sep());
      if (app.shapeOpts.kind === 'pencil') {
        const pc = app.pencil;
        items.push(
          chip('brushDraw', !pc.erase, () => app.setPencil({ erase: false }), 'Draw strokes'),
          chip('pEraser', pc.erase, () => app.setPencil({ erase: !pc.erase }), 'Eraser'),
        );
        const wBtn: HTMLButtonElement = h('button', { class: 'chip', tip: `Line width: ${pc.width} px`, onclick: () => showMenu(wBtn, [2, 4, 8, 14, 24, 40].map((w) => ({ label: `${w} px`, checked: pc.width === w, action: () => app.setPencil({ width: w }) })).concat([
          { separator: true, label: '' } as any,
          { label: 'Pen pressure changes width', checked: pc.pressure, action: () => app.setPencil({ pressure: !pc.pressure }) },
        ]), 'Line width') }, icon('radius', 20));
        items.push(wBtn);
        const sk = app.sketch;
        if (sk) {
          items.push(sep(),
            chip('undo', false, () => app.undoStroke(), 'Undo the last stroke'),
            chip('trash', false, () => app.clearSketch(), 'Clear the sketch'),
            h('button', { class: 'chip on', tip: 'Extrude the sketch into a solid (Enter)', onclick: () => app.extrudeSketch() }, icon('check', 20)));
        }
        items.push(sep());
      }
      const planes: [ShapePlane, string, string][] = [['ground', 'planeGround', 'on the ground'], ['view', 'planeView', 'facing the view'], ['surface', 'planeSurface', 'on an object’s face']];
      for (const [pl, ic, t] of planes) items.push(chip(ic, app.shapeOpts.plane === pl, () => app.setShapePlane(pl), `Draw ${t} (${SHAPE_PLANE_LABEL[pl]})`));
      items.push(sep(), chip('snap', app.settings.snap.enabled, () => { app.settings.snap.enabled = !app.settings.snap.enabled; this.renderEditBar(); }, `Snap corners to the grid (${app.settings.snap.move})`));
      const d = app.draft;
      if (d && d.kind === 'poly' && d.pts.length) {
        items.push(sep(),
          chip('undo', false, () => app.undoDraftPoint(), 'Remove the last corner'),
          chip('close', false, () => app.cancelDraft(), 'Discard this shape (Esc)'),
          h('button', { class: `chip${d.pts.length >= 3 ? ' on' : ''}`, tip: 'Close the shape (Enter)', disabled: d.pts.length < 3, onclick: () => app.closeDraft() }, icon('check', 20)));
      }
      items.push(sep(), chip('selSet', false, () => app.setShapeTool(false), 'Done: back to selecting (Esc)'));
      this.editBar.append(...items);
      return;
    }
    if (edit) {
      items.push(
        chip('vert', app.selectMode === 'vert', () => app.setSelectMode('vert'), armEdit ? 'Joint select (1)' : 'Vertex select (1)'),
        chip('edge', app.selectMode === 'edge', () => app.setSelectMode('edge'), armEdit ? 'Bone select (2)' : 'Edge select (2)'),
        armEdit ? null as any : chip('face', app.selectMode === 'face', () => app.setSelectMode('face'), 'Face select (3)'),
        sep(),
      );
    }
    if (app.mode !== 'sculpt' && app.mode !== 'weight') {
      const ops: [SelOp, string, string][] = [['set', 'selSet', 'Tap replaces selection'], ['add', 'selAdd', 'Tap adds / toggles'], ['sub', 'selSub', 'Tap removes from selection']];
      for (const [id, ic, t] of ops) items.push(chip(ic, app.selOp === id, () => { app.selOp = id; this.renderEditBar(); }, t));
      items.push(chip('selAll', false, () => app.selectAll(), 'Select all / none (A)'));
      items.push(sep());
      const gz = app.settings.gizmo;
      const gIcon: Record<string, string> = { move: 'move', rotate: 'rotate', scale: 'scale', none: 'gizmoOff' };
      const gName: Record<string, string> = { move: 'Move gizmo', rotate: 'Rotate gizmo', scale: 'Scale gizmo', none: 'No gizmo' };
      const gBtn: HTMLButtonElement = h('button', { class: `chip${gz !== 'none' ? ' on' : ''}`, tip: `Gizmo: ${gName[gz]}`, onclick: () => showMenu(gBtn, (['move', 'rotate', 'scale', 'none'] as const).map((g) => ({ label: gName[g], checked: gz === g, action: () => { app.settings.gizmo = g; this.renderEditBar(); app.vp.requestRender(); } })), 'Gizmo') }, icon(gIcon[gz], 20));
      items.push(gBtn);
    }
    if (edit && !armEdit) {
      items.push(
        chip('xray', app.vp.settings.xray, () => { app.vp.settings.xray = !app.vp.settings.xray; app.changed(); this.renderEditBar(); }, 'X-ray: see & select through'),
        chip('mirror', app.settings.mirrorX, () => { app.settings.mirrorX = !app.settings.mirrorX; this.renderEditBar(); }, 'Mirror edits across X'),
      );
      const pr = app.settings.proportional;
      const fall: [string, string][] = [['off', 'Off'], ['smooth', 'Smooth'], ['sphere', 'Sphere'], ['linear', 'Linear'], ['sharp', 'Sharp'], ['constant', 'Constant']];
      const pBtn: HTMLButtonElement = h('button', { class: `chip${pr.enabled ? ' on' : ''}`, tip: pr.enabled ? `Proportional editing: ${pr.falloff} (O)` : 'Proportional editing: off (O)', onclick: () => showMenu(pBtn, [
        ...fall.map(([f, l]) => ({ label: l, checked: f === 'off' ? !pr.enabled : pr.enabled && pr.falloff === f, action: () => { app.setPropFalloff(f as any); this.renderEditBar(); } })),
        { separator: true, label: '' },
        { label: `Radius: ${fmt(pr.radius, 3)}`, hint: 'adjust while transforming', disabled: true },
      ], 'Proportional') }, icon('proportional', 20));
      items.push(pBtn);
    }
    if (app.mode !== 'sculpt' && app.mode !== 'weight') items.push(chip('snap', app.settings.snap.enabled, () => { app.settings.snap.enabled = !app.settings.snap.enabled; this.renderEditBar(); }, 'Snap to increments'));
    const tap = app.gestures.settings.touchAsPen;
    items.push(chip('touchPen', tap, () => { app.gestures.settings.touchAsPen = !tap; this.saveInputSettings(); this.renderEditBar(); this.renderStatus(); },
      tap ? 'Touch acts like a pen: ON — 1 finger edits, 2 fingers navigate' : 'Touch acts like a pen: OFF — 1 finger navigates'));
    if (app.mode === 'weight') {
      const w = app.wbrush;
      items.push(this.slider('radius', 'Brush radius', w.radius, 5, 300, 1, (v) => { w.radius = v; app.vp.requestRender(); }, 'px'));
      items.push(this.slider('strength', 'Brush strength', w.strength, 0.01, 1, 0.01, (v) => { w.strength = v; }));
      if (w.tool === 'draw') items.push(this.slider('modeWeight', 'Weight value', w.weight, 0, 1, 0.01, (v) => { w.weight = v; }));
    }
    if (app.mode === 'sculpt') {
      const b = app.brush;
      items.push(this.slider('radius', 'Brush radius', b.radius, 5, 300, 1, (v) => { b.radius = v; app.vp.requestRender(); }, 'px'));
      items.push(this.slider('strength', 'Brush strength', b.strength, 0.01, 1, 0.01, (v) => { b.strength = v; app.vp.requestRender(); }));
      if (b.dyntopo) items.push(this.slider('detail', 'Detail size (smaller = finer)', b.detail, 2, 40, 1, (v) => { b.detail = v; }, 'px'));
    }
    this.editBar.append(...items.filter(Boolean));
  }

  slider(iconName: string, name: string, value: number, min: number, max: number, step: number, set: (v: number) => void, unit = '') {
    const out = h('span', { class: 'slider-val' }, `${fmt(value, 2)}${unit}`);
    const input = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': name }) as HTMLInputElement;
    input.addEventListener('input', () => { const v = +input.value; out.textContent = `${fmt(v, 2)}${unit}`; set(v); });
    const ic = h('span', { tip: name, style: 'display:grid' }, icon(iconName, 18));
    return h('label', { class: 'chip slider' }, ic, input, out);
  }

  /* ================================================================ modal bar */
  renderModal() {
    const app = this.app;
    const bar = this.modalBar;
    clear(bar);
    const uvModal = this.uv.modal;
    const m = app.modal;
    if (!m && !uvModal) { bar.classList.add('hidden'); this.renderTop(); return; }
    bar.classList.remove('hidden');
    const ok = h('button', { class: 'mbtn ok', tip: 'Confirm (Enter)', onclick: () => { if (uvModal) this.uv.confirm(); else app.confirmModal(); } }, icon('check', 20));
    const cancel = h('button', { class: 'mbtn cancel', tip: 'Cancel (Esc)', onclick: () => { if (uvModal) this.uv.cancel(); else app.cancelModal(); } }, icon('close', 20));
    if (uvModal) {
      const axes: ('u' | 'v')[] = ['u', 'v'];
      bar.append(
        h('div', { class: 'mlabel' }, this.uv.describe()),
        ...(uvModal.kind !== 'rotate' ? axes.map((a) => h('button', { class: `axis ${a === 'u' ? 'x' : 'y'}${uvModal.axis === a ? ' on' : ''}`, tip: `Lock to ${a.toUpperCase()}`, onclick: () => this.uv.setAxis(a) }, a.toUpperCase())) : []),
        this.numInput((v) => this.uv.setNumeric(v)),
        cancel, ok,
      );
      return;
    }
    if (m!.kind === 'transform') {
      const s = m!.session;
      const axisBtn = (a: Axis, label: string) => h('button', { class: `axis ${a}${s.axis === a ? ' on' : ''}`, tip: a === 'n' ? 'Along normal' : `Lock to ${label} axis`, onclick: () => app.setModalAxis(a) }, label);
      bar.append(...([
        h('div', { class: 'mlabel' }, (m!.label !== s.kind ? `${m!.label} · ` : '') + s.describe()),
        axisBtn('x', 'X'), axisBtn('y', 'Y'), axisBtn('z', 'Z'),
        s.customAxis ? axisBtn('n', 'N') : null as any,
        this.numInput((v) => { s.setNumeric(v); }),
        s.target.kind === 'verts' && s.target.prop ? h('div', { class: 'param' },
          h('span', { class: 'pname', tip: 'Proportional radius (wheel or [ ] also work)', style: 'display:grid' }, icon('proportional', 16)),
          h('button', { class: 'mbtn small', tip: 'Smaller radius', onclick: () => app.scalePropRadius(1 / 1.25) }, icon('minus', 16)),
          h('span', { class: 'pval' }, fmt(app.settings.proportional.radius, 3)),
          h('button', { class: 'mbtn small', tip: 'Larger radius', onclick: () => app.scalePropRadius(1.25) }, icon('plus', 16)),
        ) : null as any,
        cancel, ok,
      ] as (Node | null)[]).filter((x): x is Node => !!x));
      if (m!.flavor === 'button') bar.append(h('div', { class: 'mhint' }, 'Drag anywhere in the view'));
    } else {
      bar.append(h('div', { class: 'mlabel' }, m!.label));
      m!.params.forEach((p, i) => {
        bar.append(h('div', { class: 'param' },
          h('span', { class: 'pname' }, p.name),
          h('button', { class: 'mbtn small', tip: `Decrease ${p.name.toLowerCase()}`, onclick: () => app.setParam(i, p.value - p.step) }, icon('minus', 16)),
          p.choices || (p.int && p.min === 0 && p.max === 1)
            // named options and on/off: tap the value to cycle
            ? h('button', { class: 'pval cycle', tip: `Change ${p.name.toLowerCase()}`, onclick: () => app.setParam(i, p.value >= p.max ? p.min : p.value + p.step) }, p.choices ? p.choices[p.value] ?? String(p.value) : p.value ? 'on' : 'off')
            : h('span', { class: 'pval' }, p.int ? String(p.value) : fmt(p.value, 3)),
          h('button', { class: 'mbtn small', tip: `Increase ${p.name.toLowerCase()}`, onclick: () => app.setParam(i, p.value + p.step) }, icon('plus', 16)),
        ));
      });
      const dragged = m!.params.find((p) => !p.choices) ?? m!.params[0];
      bar.append(cancel, ok, h('div', { class: 'mhint' }, `Drag in the view to adjust ${dragged.name.toLowerCase().replace(/°$/, '')} · tap the view or ✓ to finish`));
    }
    this.renderTop();
  }

  private numInput(apply: (v: number) => void) {
    const inp = h('input', { class: 'num', type: 'text', inputmode: 'decimal', placeholder: '123', enterkeyhint: 'done' }) as HTMLInputElement;
    inp.addEventListener('change', () => { const v = parseFloat(inp.value); if (isFinite(v)) apply(v); });
    return inp;
  }

  /* ================================================================ timeline */
  private tlDragging = false;

  renderTimeline() {
    const app = this.app;
    const arm = app.animArm;
    const act = app.action;
    const show = !!arm && (app.mode === 'pose' || (app.mode === 'object' && !!act));
    this.timeline.classList.toggle('hidden', !show);
    if (!show) return;
    // during playback / scrubbing only move the playhead
    const track = this.timeline.querySelector('.tl-track') as HTMLElement | null;
    const start = act?.start ?? 1, end = act?.end ?? 48;
    const x = (f: number) => `${((f - start) / Math.max(1, end - start)) * 100}%`;
    const frameInput = this.timeline.querySelector('input.num') as HTMLInputElement | null;
    if (track && (app.playing || this.tlDragging) && this.timeline.dataset.key === `${arm!.id}|${app.mode}|${start}|${end}`) {
      const head = track.querySelector('.tl-head') as HTMLElement;
      head.style.left = x(app.frame);
      (head.firstChild as HTMLElement).textContent = String(Math.round(app.frame));
      if (frameInput && document.activeElement !== frameInput) frameInput.value = String(Math.round(app.frame));
      return;
    }
    this.timeline.dataset.key = `${arm!.id}|${app.mode}|${start}|${end}`;
    clear(this.timeline);
    const chip = (iconName: string, tip: string, action: () => void, on = false) => h('button', { class: `chip${on ? ' on' : ''}`, tip, onclick: action }, icon(iconName, 20));
    const tr = h('div', { class: 'tl-track', tip: 'Drag to scrub' });
    for (let f = Math.ceil(start / 10) * 10; f <= end; f += 10) tr.append(h('div', { class: 'tl-mark', style: `left:${x(f)}` }));
    for (const k of app.timelineKeys()) if (k >= start && k <= end) tr.append(h('div', { class: 'tl-tick', style: `left:${x(k)}` }));
    tr.append(h('div', { class: 'tl-head', style: `left:${x(app.frame)}` }, h('span', {}, String(Math.round(app.frame)))));
    const scrub = (e: PointerEvent) => {
      const r = tr.getBoundingClientRect();
      const t = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width)));
      app.setFrame(Math.round(start + t * (end - start)));
    };
    tr.addEventListener('pointerdown', (e) => { e.preventDefault(); if (app.playing) app.togglePlay(); this.tlDragging = true; tr.setPointerCapture(e.pointerId); scrub(e); });
    tr.addEventListener('pointermove', (e) => { if (this.tlDragging) scrub(e); });
    const stop = () => { if (!this.tlDragging) return; this.tlDragging = false; this.renderTimeline(); };
    tr.addEventListener('pointerup', stop);
    tr.addEventListener('pointercancel', stop);
    const fi = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(Math.round(app.frame)), 'aria-label': 'Frame' }) as HTMLInputElement;
    fi.addEventListener('change', () => { const v = parseFloat(fi.value); if (isFinite(v)) app.setFrame(Math.round(v)); });
    const actBtn: HTMLButtonElement = h('button', { class: 'chip tl-action', tip: 'Actions (animation clips)', onclick: () => showMenu(actBtn, this.actionItems(), 'Actions') }, icon('film', 18), act?.name ?? 'No action');
    const posing = app.mode === 'pose';
    this.timeline.append(...([
      chip(app.playing ? 'pause' : 'play', app.playing ? 'Pause (Space)' : 'Play (Space)', () => app.togglePlay(), app.playing),
      chip('prevKey', 'Previous key (↓)', () => app.jumpKey(-1)),
      posing ? chip('key', 'Insert keyframe for selected bones (I)', () => app.insertKey()) : null as any,
      posing ? chip('keyDel', 'Delete keyframe (Alt+I)', () => app.deleteKey()) : null as any,
      chip('nextKey', 'Next key (↑)', () => app.jumpKey(1)),
      tr,
      h('span', { class: 'tl-range' }, `${start}–${end} · ${act?.fps ?? 24}fps`),
      fi,
      posing ? chip('autoKey', app.autoKey ? 'Auto-key: on — confirming a pose transform keys it' : 'Auto-key: off', () => { app.autoKey = !app.autoKey; this.renderTimeline(); }, app.autoKey) : null as any,
      actBtn,
    ] as (Node | null)[]).filter((n): n is Node => !!n));
  }

  private actionItems(): MenuItem[] {
    const app = this.app;
    const arm = app.animArm?.armature;
    if (!arm) return [];
    const act = app.action;
    const items: MenuItem[] = arm.actions.map((a, i) => ({ label: a.name, hint: `${a.start}–${a.end}`, checked: i === arm.activeAction, action: () => app.setActiveAction(i) }));
    if (items.length) items.push({ separator: true, label: '' });
    items.push(
      { label: 'New action', hint: 'starts from rest pose', action: () => app.newAction() },
      { label: 'Duplicate action', disabled: !act, action: () => app.newAction(true) },
      { label: 'Rename…', disabled: !act, action: () => this.promptText('Rename action', act!.name, (v) => app.renameAction(v)) },
      { label: 'Frame range & speed…', action: () => this.rangeDialog() },
      { label: 'Key interpolation', disabled: !act, submenu: () => [
        { label: 'Ease in/out', action: () => app.setKeyInterp('ease') },
        { label: 'Linear', action: () => app.setKeyInterp('linear') },
        { label: 'Constant (step)', action: () => app.setKeyInterp('constant') },
      ] },
      { label: 'Delete action', disabled: !act, action: () => app.deleteAction() },
    );
    return items;
  }

  private promptText(title: string, value: string, done: (v: string) => void) {
    const inp = h('input', { class: 'text', value }) as HTMLInputElement;
    dialog(title, h('div', { class: 'settings' }, inp), [{ label: 'Cancel' }, { label: 'OK', primary: true, action: () => done(inp.value) }]);
    setTimeout(() => inp.select(), 50);
  }

  private rangeDialog() {
    const act = this.app.action;
    const num = (label: string, v: number) => { const i = h('input', { class: 'num', type: 'text', inputmode: 'numeric', value: String(v) }) as HTMLInputElement; return [h('div', { class: 'row' }, h('span', { class: 'vlabel wide' }, label), i), i] as const; };
    const [r1, s1] = num('Start frame', act?.start ?? 1), [r2, s2] = num('End frame', act?.end ?? 48), [r3, s3] = num('Frames per second', act?.fps ?? 24);
    dialog('Frame range & speed', h('div', { class: 'settings' }, r1, r2, r3), [{ label: 'Cancel' }, { label: 'Apply', primary: true, action: () => {
      const a = parseFloat(s1.value), b = parseFloat(s2.value), f = parseFloat(s3.value);
      if (isFinite(a) && isFinite(b)) this.app.setActionRange(a, b, isFinite(f) ? f : undefined);
    } }]);
  }

  /* ================================================================ status */
  renderStatus() {
    const app = this.app;
    clear(this.statusEl);
    const a = app.active;
    let stats = '';
    if (a?.armature && app.mode !== 'object') {
      stats = `${a.armature.bones.length} bones` + (app.mode === 'pose' ? `  sel ${a.armature.selected.length}` : `  joints ${a.mesh.selV.size}/${a.mesh.verts.length}`);
    } else if (a && (app.isEditLike || app.mode === 'sculpt' || app.mode === 'weight')) {
      const s = a.mesh.stats();
      stats = app.isEditLike ? `V ${a.mesh.selV.size}/${s.verts}  E ${a.mesh.selE.size}/${s.edges}  F ${a.mesh.selF.size}/${s.faces}  Tris ${s.tris}` : `V ${s.verts}  F ${s.faces}  Tris ${s.tris}`;
    } else {
      let v = 0, f = 0, t = 0;
      for (const o of app.scene.objects) { const s = o.mesh.stats(); v += s.verts; f += s.faces; t += s.tris; }
      stats = `${app.scene.objects.length} obj  V ${v}  F ${f}  Tris ${t}`;
    }
    const hint = app.statusText || this.hint();
    const mode = MODES.find((m) => m.id === app.mode);
    if (mode) this.statusEl.append(h('div', { class: 'smode' }, mode.short));
    this.statusEl.append(h('div', { class: 'stats' }, stats));
    if (hint) this.statusEl.append(h('div', { class: 'hint' }, hint));
  }

  private hint(): string {
    const app = this.app;
    const pen = app.gestures.penMode;
    if (app.modal || this.uv.modal) return '';
    if (app.mode === 'paint') return this.paint.hint();
    if (app.gestures.settings.touchAsPen && !pen) {
      if (app.mode === 'sculpt') return 'Touch = pen: 1 finger sculpts anywhere · 2 fingers pan/zoom · orbit with the nav buttons';
      return 'Touch = pen: tap select · drag empty = box select · drag element = move · 2 fingers pan/zoom · orbit with the nav buttons';
    }
    if (app.mode === 'weight') return `Painting ${app.weightGroup ?? '(no group)'} · blue 0 → red 1 · ${pen ? 'pen paints, fingers navigate' : 'drag on mesh to paint · drag off mesh to orbit'} · Ctrl inverts add/subtract`;
    if (app.mode === 'pose') return (pen ? 'Pen: tap a bone to select, drag a bone to rotate it · fingers navigate' : 'Tap a bone to select · drag a bone to rotate it · R/G/S + X/Y/Z for exact moves') + ' · ◆ keys the selected bones at this frame';
    if (app.isEditLike && app.active?.armature) return 'Tap joints or bones · drag a joint to move it · Extrude (E) grows a child bone from the selected joint';
    if (app.mode === 'sculpt' && app.brush.dyntopo) return (pen ? 'Pen sculpts' : 'Drag on mesh to sculpt') + ' · dynamic topology adds detail under the brush (Detail slider)';
    if (app.mode === 'sculpt') return pen ? 'Pen sculpts (pressure) · fingers navigate' : 'Drag on mesh to sculpt · drag off mesh to orbit · 2 fingers pan/zoom';
    if (app.mode === 'object' && app.shapeTool) {
      const k = app.shapeOpts.kind, d = app.draft;
      if (k === 'pencil') return `Pencil on ${app.sketch ? 'the sketch plane' : SHAPE_PLANE_LABEL[app.shapeOpts.plane].toLowerCase()}: ${app.shapeHint()} · 2 fingers pan/zoom · orbit with the nav buttons`;
      const what = k === 'poly' && d?.pts.length ? (d.pts.length >= 3 ? 'Tap the next corner · tap the first corner, ✓ or Enter to close' : 'Tap the next corner') : app.shapeHint();
      return `${SHAPE_LABEL[k]} on ${SHAPE_PLANE_LABEL[app.shapeOpts.plane].toLowerCase()}: ${what} · then drag to set the depth · 2 fingers pan/zoom · orbit with the nav buttons`;
    }
    if (app.tool === 'loopcut') return 'Tap an edge to insert an edge loop';
    if (app.tool === 'knife') return 'Knife: drag a line across faces to cut · starts/ends snap to vertices · 2 fingers navigate';
    if (app.isEditLike) return pen ? 'Pen: tap select, drag empty = box, drag vertex = move · fingers navigate' : 'Tap select · drag vertex to move · hold+drag box select · 1 finger orbit · 2 fingers pan/zoom · 2-finger tap undo';
    return (pen ? 'Pen: tap select, drag = box select · fingers navigate' : 'Tap select · double-tap object to edit · 1 finger orbit · 2 fingers pan/zoom') + ' · long-press any icon for its name';
  }

  /* ================================================================ nav widget */
  private navWidget() {
    const wrap = h('div', { class: 'nav' });
    const drag = (name: string, title: string, fn: (dx: number, dy: number) => void) => {
      const b = h('button', { class: 'navbtn', tip: title }, icon(name, 20));
      let last: { x: number; y: number } | null = null;
      b.addEventListener('pointerdown', (e) => { e.preventDefault(); b.setPointerCapture(e.pointerId); last = { x: e.clientX, y: e.clientY }; b.classList.add('on'); });
      b.addEventListener('pointermove', (e) => { if (!last) return; fn(e.clientX - last.x, e.clientY - last.y); last = { x: e.clientX, y: e.clientY }; });
      const end = () => { last = null; b.classList.remove('on'); };
      b.addEventListener('pointerup', end);
      b.addEventListener('pointercancel', end);
      return b;
    };
    const tapBtn = (name: string, title: string, fn: (b: HTMLElement) => void) => { const b: HTMLButtonElement = h('button', { class: 'navbtn', tip: title, onclick: () => fn(b) }, icon(name, 20)); return b; };
    wrap.append(
      drag('orbit', 'Orbit (drag)', (dx, dy) => { this.app.vp.cam.orbit(dx, dy); this.app.redraw(); }),
      drag('pan', 'Pan (drag)', (dx, dy) => { this.app.vp.cam.pan(dx, dy, this.app.vp.height); this.app.redraw(); }),
      drag('zoom', 'Zoom (drag up/down)', (_dx, dy) => this.app.zoomAt(Math.exp(dy * 0.01), -1, -1)),
      tapBtn('frame', 'Frame selection', () => this.app.frameSelected()),
      tapBtn('views', 'Views', (b) => showMenu(b, [
        { label: 'Front', hint: 'Num1', action: () => this.app.setView('front') },
        { label: 'Back', action: () => this.app.setView('back') },
        { label: 'Right', hint: 'Num3', action: () => this.app.setView('right') },
        { label: 'Left', action: () => this.app.setView('left') },
        { label: 'Top', hint: 'Num7', action: () => this.app.setView('top') },
        { label: 'Bottom', action: () => this.app.setView('bottom') },
        { separator: true, label: '' },
        { label: 'Orthographic', checked: this.app.vp.cam.ortho, action: () => this.app.toggleOrtho() },
        { label: 'Frame all', action: () => this.app.frameAll() },
        { label: 'Wireframe', checked: this.app.vp.settings.wireframe, action: () => { this.app.vp.settings.wireframe = !this.app.vp.settings.wireframe; this.app.changed(); } },
        { label: 'Grid', checked: this.app.vp.settings.showGrid, action: () => { this.app.vp.settings.showGrid = !this.app.vp.settings.showGrid; this.app.redraw(); } },
      ], 'View')),
    );
    return wrap;
  }

  /* ================================================================ properties panel */
  renderPanel() {
    const app = this.app;
    if (!app.settings.panelOpen) return;
    // don't rebuild while the user is typing in the panel
    if (this.panel.contains(document.activeElement) && (document.activeElement as HTMLElement).tagName === 'INPUT' && (document.activeElement as HTMLInputElement).type !== 'range') return;
    this.panelScroll = this.panel.scrollTop;
    clear(this.panel);
    // on phones the panel covers the view: give it an obvious way out
    this.panel.append(h('div', { class: 'panelclose' }, h('span', {}, 'Properties'), h('button', { class: 'iconbtn small', tip: 'Close panel', onclick: () => { app.settings.panelOpen = false; this.renderAll(); } }, icon('close', 18))));
    const sec = (title: string, ...c: (Node | null)[]) => h('section', { class: 'psec' }, h('h3', {}, title), ...c);
    // outliner
    const list = h('div', { class: 'outliner' }, app.scene.objects.map((o) => h('div', {
      class: `orow${app.scene.selected.has(o.id) ? ' sel' : ''}${app.scene.activeId === o.id ? ' act' : ''}`,
      onclick: (e: MouseEvent) => { if (app.mode !== 'object') app.setMode('object'); app.selectObject(o, e.shiftKey || app.selOp === 'add' ? 'add' : 'set'); },
    },
      h('span', { class: 'oname' }, o.name),
      h('span', { class: 'ostat' }, o.armature ? `${o.armature.bones.length}b` : `${o.mesh.faces.length}f`),
      h('button', { class: 'iconbtn small', tip: o.visible ? 'Hide' : 'Show', onclick: (e: Event) => { e.stopPropagation(); app.record('Visibility'); o.visible = !o.visible; app.changed(); } }, icon(o.visible ? 'eye' : 'eyeoff', 18)),
    )));
    this.panel.append(sec('Scene', list));

    const a = app.active;
    if (app.mode === 'sculpt') this.panel.append(this.brushSection());
    if (app.mode === 'paint') { this.panel.append(...this.paint.panel()); this.panel.scrollTop = this.panelScroll; return; }
    if (app.mode === 'weight' && a) this.panel.append(this.weightSection());
    if (app.mode === 'pose' && a?.armature) this.panel.append(this.rigControlsSection(a));
    if (a) {
      // object properties
      const name = h('input', { class: 'text', value: a.name }) as HTMLInputElement;
      name.addEventListener('change', () => { app.record('Rename'); a.name = name.value || a.name; app.changed(); this.renderTop(); });
      const vec = (label: string, get: () => V3, set: (v: V3) => void, conv = (x: number) => x, inv = (x: number) => x) => {
        const v = get();
        return h('div', { class: 'vecrow' }, h('span', { class: 'vlabel' }, label), ...[0, 1, 2].map((i) => {
          const inp = h('input', { class: `num ax${i}`, type: 'text', inputmode: 'decimal', value: fmt(conv(v[i])) }) as HTMLInputElement;
          inp.addEventListener('change', () => { const x = parseFloat(inp.value); if (!isFinite(x)) return; app.record(label); const nv = [...get()] as V3; nv[i] = inv(x); set(nv); app.changed(); });
          return inp;
        }));
      };
      this.panel.append(sec('Object',
        h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Name'), name),
        vec('Location', () => a.position, (v) => (a.position = v)),
        vec('Rotation°', () => a.rotation, (v) => (a.rotation = v), deg, rad),
        vec('Scale', () => a.scale, (v) => (a.scale = v)),
        a.armature ? null : vec('Size', () => { const e = app.extents(a); return [e[0] * Math.abs(a.scale[0]), e[1] * Math.abs(a.scale[1]), e[2] * Math.abs(a.scale[2])]; }, (v) => {
          const e = app.extents(a);
          a.scale = a.scale.map((s, i) => (e[i] > 1e-9 && v[i] > 0 ? Math.sign(s || 1) * v[i] / e[i] : s)) as V3;
        }),
        h('div', { class: 'row' },
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: a.smooth, onchange: (e: Event) => app.setShading((e.target as HTMLInputElement).checked) }), 'Smooth shading'),
        ),
      ));
      if (a.armature) {
        this.panel.append(this.bonesSection(a));
        this.panel.scrollTop = this.panelScroll;
        return;
      }
      // modifiers
      const mods = h('div', {}, a.modifiers.map((md) => {
        const head = h('div', { class: 'modhead' },
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: md.enabled, onchange: (e: Event) => { app.record('Toggle modifier'); md.enabled = (e.target as HTMLInputElement).checked; app.changed(); } }), MOD_NAMES[md.type]),
          h('div', { class: 'spacer' }),
          a.modifiers.indexOf(md) > 0 ? h('button', { class: 'iconbtn small', tip: 'Move up the stack', onclick: () => {
            const i = a.modifiers.indexOf(md);
            if (i <= 0) return;
            app.record('Reorder modifiers');
            a.modifiers.splice(i, 1); a.modifiers.splice(i - 1, 0, md); app.changed();
          } }, '↑') : null,
          h('button', { class: 'tiny', onclick: () => app.applyModifiers(md.id) }, 'Apply'),
          h('button', { class: 'iconbtn small', tip: 'Remove modifier', onclick: () => { app.record('Remove modifier'); a.modifiers = a.modifiers.filter((x) => x !== md); app.changed(); } }, icon('trash', 16)),
        );
        let body: Node;
        if (md.type === 'mirror') {
          body = h('div', { class: 'row seg' }, ['X', 'Y', 'Z'].map((l, i) => h('button', { class: `segbtn${md.axis === i ? ' on' : ''}`, onclick: () => { app.record('Mirror axis'); md.axis = i as 0 | 1 | 2; app.changed(); } }, l)));
        } else if (md.type === 'subsurf') {
          body = h('div', { class: 'row seg' }, h('span', { class: 'vlabel' }, 'Levels'), [1, 2, 3].map((l) => h('button', { class: `segbtn${md.levels === l ? ' on' : ''}`, onclick: () => { app.record('Subdiv levels'); md.levels = l; app.changed(); } }, String(l))));
        } else if (md.type === 'armature') {
          const arms = app.armatures();
          body = h('div', {},
            h('div', { class: 'row seg' }, h('span', { class: 'vlabel' }, 'Rig'), arms.length ? arms.map((ar) => h('button', { class: `segbtn${md.target === ar.id ? ' on' : ''}`, onclick: () => { app.record('Armature target'); md.target = ar.id; app.changed(); } }, ar.name)) : h('span', { class: 'note' }, 'no armature in scene')),
            h('div', { class: 'note' }, `${a.mesh.groups.length} vertex group${a.mesh.groups.length === 1 ? '' : 's'} · deforms in Object & Pose mode`),
          );
        } else if (md.type === 'boolean') {
          const cands = app.scene.objects.filter((o) => o !== a && !o.armature && o.mesh.faces.length);
          const t = md.target ? app.scene.byId(md.target) : null;
          body = h('div', {},
            h('div', { class: 'row seg' }, h('span', { class: 'vlabel' }, 'Op'), ([['difference', 'Minus'], ['union', 'Union'], ['intersect', 'Intersect']] as const).map(([v, l]) =>
              h('button', { class: `segbtn${(md.boolOp ?? 'difference') === v ? ' on' : ''}`, onclick: () => { app.record('Boolean operation'); md.boolOp = v; app.changed(); } }, l))),
            h('div', { class: 'row seg wrap' }, h('span', { class: 'vlabel' }, 'Object'), cands.length ? cands.map((o) =>
              h('button', { class: `segbtn${md.target === o.id ? ' on' : ''}`, onclick: () => { app.record('Boolean object'); md.target = o.id; if ((md.boolOp ?? 'difference') !== 'union') o.display = 'wire'; app.changed(); } }, o.name)) : h('span', { class: 'note' }, 'add another mesh object')),
            t ? h('div', { class: 'row' },
              h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: t.display === 'wire', onchange: (e: Event) => app.setObjectDisplay(t, (e.target as HTMLInputElement).checked ? 'wire' : 'solid') }), `Show ${t.name} as wire`),
              h('button', { class: 'tiny', onclick: () => { app.scene.selected = new Set([t.id]); app.scene.activeId = t.id; app.changed(); } }, 'Select')) : null,
          );
        } else if (md.type === 'remesh' || md.type === 'decimate') body = this.heavyModifierBody(md);
        else body = this.shapeModifierBody(md);
        return h('div', { class: 'mod' }, head, body);
      }));
      const addMod: HTMLButtonElement = h('button', { class: 'tiny', onclick: () => showMenu(addMod, [
        { label: 'Mirror', action: () => app.addModifier('mirror') },
        { label: 'Subdivision surface', action: () => app.addModifier('subsurf') },
        { label: 'Remesh', hint: 'voxel / blocks / isotropic', action: () => app.addModifier('remesh') },
        { label: 'Decimate', hint: 'collapse / un-subdiv / planar', action: () => app.addModifier('decimate') },
        { label: 'Array', hint: 'repeat along an axis', action: () => app.addModifier('array') },
        { label: 'Solidify', hint: 'give surfaces thickness', action: () => app.addModifier('solidify') },
        { label: 'Simple deform', hint: 'twist / bend / taper / stretch', action: () => app.addModifier('deform') },
        { label: 'Smooth', hint: 'relax vertices', action: () => app.addModifier('smooth') },
        { label: 'Wave', hint: 'sine displacement', action: () => app.addModifier('wave') },
        { label: 'Armature', hint: 'bind via Rig menu', action: () => app.addModifier('armature') },
        { label: 'Boolean', hint: 'union / minus / intersect', action: () => app.addBooleanModifier('difference') },
      ], 'Add modifier') }, '+ Add modifier');
      const evalFaces = app.vp.view(a.id)?.evalMesh?.faces.length;
      const resultRow = a.modifiers.some((m) => m.enabled) && evalFaces !== undefined
        ? h('div', { class: 'note' }, `result: ${evalFaces} faces (base ${a.mesh.faces.length})${a.modifiers.some((m) => m.enabled && (m.type === 'remesh' || m.type === 'decimate')) ? ' · remesh/decimate are hidden in edit mode' : ''}`)
        : null;
      this.panel.append(sec('Modifiers', mods, resultRow, h('div', { class: 'row' }, addMod,
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: app.vp.settings.showModifiersInEdit, onchange: (e: Event) => { app.vp.settings.showModifiersInEdit = (e.target as HTMLInputElement).checked; app.changed(); } }), 'Show in edit'))));
      // material
      const color = colorPicker({
        id: a.id,
        value: a.material.color,
        onBegin: () => app.record('Colour'),
        onInput: (hex) => { a.material.color = hex; app.redraw(); },
        onCommit: (hex) => { a.material.color = hex; app.changed(); },
      });
      const rough = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: String(a.material.roughness) }) as HTMLInputElement;
      rough.addEventListener('input', () => { a.material.roughness = +rough.value; app.redraw(); });
      rough.addEventListener('change', () => app.changed());
      const metal = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: String(a.material.metalness) }) as HTMLInputElement;
      metal.addEventListener('input', () => { a.material.metalness = +metal.value; app.redraw(); });
      metal.addEventListener('change', () => app.changed());
      const opac = h('input', { type: 'range', min: '0', max: '1', step: '0.01', value: String(a.material.opacity ?? 1) }) as HTMLInputElement;
      let opRec = false;
      opac.addEventListener('input', () => { if (!opRec) { app.record('Opacity'); opRec = true; } a.material.opacity = +opac.value; app.redraw(); });
      opac.addEventListener('change', () => { opRec = false; app.changed(); });
      this.panel.append(sec('Material',
        color,
        h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Rough'), rough),
        h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Metal'), metal),
        h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Opacity'), opac),
        h('div', { class: 'row' }, h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!a.material.unlit, onchange: (e: Event) => { app.record('Unlit'); a.material.unlit = (e.target as HTMLInputElement).checked; app.changed(); } }), 'Unlit (shadeless)')),
        h('div', { class: 'row' },
          h('button', { class: 'tiny', onclick: () => this.loadTexture() }, a.material.texture ? 'Replace texture' : 'Load texture'),
          a.material.texture ? h('button', { class: 'tiny', onclick: () => this.setTexture(null) }, 'Remove') : null),
        a.material.texture ? h('img', { class: 'texthumb', src: a.material.texture }) : null,
      ));
    }
    this.panel.scrollTop = this.panelScroll;
  }

  /** Settings UI for the lightweight shape modifiers (live while dragging sliders). */
  private shapeModifierBody(md: Modifier): Node {
    const app = this.app;
    const seg = <T extends string | number>(label: string, opts: [T, string][], cur: T | undefined, set: (v: T) => void) =>
      h('div', { class: 'row seg' }, h('span', { class: 'vlabel' }, label), opts.map(([v, l]) => h('button', { class: `segbtn${cur === v ? ' on' : ''}`, onclick: () => { app.record(label); set(v); app.changed(); } }, l)));
    const check = (label: string, v: boolean | undefined, set: (x: boolean) => void) =>
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!v, onchange: (e: Event) => { app.record(label); set((e.target as HTMLInputElement).checked); app.changed(); } }), label);
    /** Range slider that updates live and records one undo step per drag; the number box accepts any value. */
    const range = (label: string, v: number, min: number, max: number, step: number, set: (x: number) => void) => {
      const r = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(Math.min(max, Math.max(min, v))) }) as HTMLInputElement;
      const box = h('input', { class: 'num', type: 'text', inputmode: 'decimal', value: fmt(v, 3) }) as HTMLInputElement;
      let recorded = false;
      r.addEventListener('input', () => {
        if (!recorded) { app.record(label); recorded = true; }
        set(+r.value); box.value = fmt(+r.value, 3); app.redraw();
      });
      r.addEventListener('change', () => { recorded = false; app.changed(); });
      box.addEventListener('change', () => { const x = parseFloat(box.value); if (isFinite(x)) { app.record(label); set(x); app.changed(); } });
      return h('div', { class: 'row modrange' }, h('span', { class: 'vlabel' }, label), r, box);
    };
    const axis = (label = 'Axis') => seg(label, [[0, 'X'], [1, 'Y'], [2, 'Z']] as [0 | 1 | 2, string][], md.axis ?? 0, (v) => (md.axis = v));
    switch (md.type) {
      case 'array':
        return h('div', {}, axis(),
          range('Count', md.count ?? 3, 1, 32, 1, (x) => (md.count = Math.max(1, Math.round(x)))),
          range('Relative', md.relOffset ?? 1, -3, 3, 0.01, (x) => (md.relOffset = x)),
          range('Constant', md.constOffset ?? 0, -2, 2, 0.01, (x) => (md.constOffset = x)),
          check('Merge touching vertices', md.merge, (x) => (md.merge = x)));
      case 'solidify':
        return h('div', {},
          range('Thickness', md.thickness ?? 0.05, 0, 1, 0.001, (x) => (md.thickness = x)),
          range('Offset', md.offset ?? -1, -1, 1, 0.01, (x) => (md.offset = x)),
          check('Fill rim', md.rim, (x) => (md.rim = x)));
      case 'deform': {
        const mode = md.deformMode ?? 'twist';
        const angular = mode === 'twist' || mode === 'bend';
        return h('div', {},
          seg('Mode', [['twist', 'Twist'], ['bend', 'Bend'], ['taper', 'Taper'], ['stretch', 'Stretch']], mode, (v) => { md.deformMode = v; md.amount = v === 'twist' || v === 'bend' ? 45 : 0.5; }),
          axis(),
          angular ? range('Angle°', md.amount ?? 45, -360, 360, 1, (x) => (md.amount = x))
            : range('Factor', md.amount ?? 0.5, -2, 2, 0.01, (x) => (md.amount = x)));
      }
      case 'smooth':
        return h('div', {},
          range('Factor', md.amount ?? 0.5, 0, 1, 0.01, (x) => (md.amount = x)),
          range('Repeat', md.iterations ?? 4, 1, 30, 1, (x) => (md.iterations = Math.round(x))));
      case 'wave':
        return h('div', {}, axis('Along'),
          range('Height', md.amount ?? 0.1, -1, 1, 0.005, (x) => (md.amount = x)),
          range('Length', md.width ?? 1, 0.05, 5, 0.01, (x) => (md.width = x)));
      default: return h('div', {});
    }
  }

  /** Settings UI for the remesh / decimate modifiers. Changes recompute after a frame so a busy hint shows. */
  private heavyModifierBody(md: Modifier): Node {
    const app = this.app;
    const commit = (label: string, f: () => void) => {
      app.record(label);
      f();
      app.status('Updating modifiers…', 0);
      this.renderPanel();
      setTimeout(() => { app.changed(); app.status('', 1); this.renderPanel(); }, 30);
    };
    const seg = <T extends string | number>(label: string, opts: [T, string][], cur: T | undefined, set: (v: T) => void) =>
      h('div', { class: 'row seg' }, h('span', { class: 'vlabel' }, label), opts.map(([v, l]) => h('button', { class: `segbtn${cur === v ? ' on' : ''}`, onclick: () => commit(label, () => set(v)) }, l)));
    const check = (label: string, v: boolean | undefined, set: (x: boolean) => void) =>
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: !!v, onchange: (e: Event) => commit(label, () => set((e.target as HTMLInputElement).checked)) }), label);
    const num = (label: string, v: number, set: (x: number) => void, factor = 1.25) => {
      const inp = h('input', { class: 'num', type: 'text', inputmode: 'decimal', value: fmt(v, 4) }) as HTMLInputElement;
      inp.addEventListener('change', () => { const x = parseFloat(inp.value); if (isFinite(x) && x > 0) commit(label, () => set(x)); });
      return h('div', { class: 'row' }, h('span', { class: 'vlabel' }, label),
        h('button', { class: 'mbtn small', tip: `Smaller ${label.toLowerCase()}`, onclick: () => commit(label, () => set(v / factor)) }, icon('minus', 14)),
        inp,
        h('button', { class: 'mbtn small', tip: `Larger ${label.toLowerCase()}`, onclick: () => commit(label, () => set(v * factor)) }, icon('plus', 14)));
    };
    if (md.type === 'remesh') {
      const mode = md.remeshMode ?? 'voxel';
      return h('div', {},
        seg('Mode', [['voxel', 'Voxel'], ['blocks', 'Blocks'], ['isotropic', 'Isotropic']], mode, (v) => (md.remeshMode = v)),
        num(mode === 'isotropic' ? 'Edge len' : 'Voxel', md.size ?? 0.05, (x) => (md.size = x)),
        mode === 'voxel' ? seg('Smooth', [[0, '0'], [1, '1'], [2, '2'], [4, '4']], md.smooth ?? 1, (v) => (md.smooth = v)) : null,
        mode === 'voxel' ? check('Project onto original', md.project, (x) => (md.project = x)) : null,
        mode === 'isotropic' ? seg('Iterations', [[2, '2'], [4, '4'], [8, '8']], md.iterations ?? 4, (v) => (md.iterations = v)) : null,
        mode === 'isotropic' ? check('Quads where possible', md.quads, (x) => (md.quads = x)) : null,
      );
    }
    const mode = md.decimateMode ?? 'collapse';
    const ratio = h('input', { type: 'range', min: '0.01', max: '1', step: '0.01', value: String(md.ratio ?? 0.5) }) as HTMLInputElement;
    const ratioVal = h('span', { class: 'slider-val' }, fmt(md.ratio ?? 0.5, 2));
    ratio.addEventListener('input', () => { ratioVal.textContent = fmt(+ratio.value, 2); });
    ratio.addEventListener('change', () => commit('Decimate ratio', () => (md.ratio = +ratio.value)));
    return h('div', {},
      seg('Mode', [['collapse', 'Collapse'], ['unsubdivide', 'Un-subdiv'], ['planar', 'Planar']], mode, (v) => (md.decimateMode = v)),
      mode === 'collapse' ? h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Ratio'), ratio, ratioVal) : null,
      mode === 'collapse' ? check('Quads where possible', md.quads, (x) => (md.quads = x)) : null,
      mode === 'collapse' ? check('Keep open borders', md.keepBoundary !== false, (x) => (md.keepBoundary = x)) : null,
      mode === 'unsubdivide' ? seg('Levels', [[1, '1'], [2, '2'], [3, '3']], md.iterations ?? 1, (v) => (md.iterations = v)) : null,
      mode === 'planar' ? num('Angle°', md.angle ?? 5, (x) => (md.angle = Math.min(90, x)), 1.5) : null,
      mode === 'planar' ? check('Stop at seams', md.delimitSeams, (x) => (md.delimitSeams = x)) : null,
    );
  }

  /** Bone list + active bone settings for an armature object. */
  private bonesSection(o: SceneObject) {
    const app = this.app, arm = o.armature!;
    const depth = (i: number) => { let d = 0; for (let p = arm.bones[i].parent; p >= 0 && d < 32; p = arm.bones[p].parent) d++; return d; };
    const order: number[] = [];
    const visit = (i: number) => { order.push(i); arm.bones.forEach((b, k) => { if (b.parent === i) visit(k); }); };
    arm.bones.forEach((b, i) => { if (b.parent < 0 || b.parent >= arm.bones.length) visit(i); });
    const editing = app.mode === 'edit' && app.editObj === o;
    const isSel = (i: number) => editing ? o.mesh.selV.has(arm.bones[i].head) && o.mesh.selV.has(arm.bones[i].tail) : app.mode === 'pose' && arm.selected.includes(i);
    const list = h('div', { class: 'outliner' }, order.map((i) => h('div', {
      class: `orow${isSel(i) ? ' sel' : ''}${arm.active === i ? ' act' : ''}`,
      style: `padding-left:${8 + depth(i) * 12}px`,
      onclick: () => app.pickBoneFromList(o, i),
    }, h('span', { class: 'oname' }, arm.bones[i].name), arm.bones[i].deform ? null : h('span', { class: 'ostat' }, 'no deform'))));
    const out = h('section', { class: 'psec' }, h('h3', {}, `Bones · ${arm.bones.length}`), list);
    const i = arm.active;
    const b = arm.bones[i];
    if (!b) { out.append(h('div', { class: 'note' }, 'Tap a bone to edit its name, parent and roll.')); return out; }
    const name = h('input', { class: 'text', value: b.name }) as HTMLInputElement;
    name.addEventListener('change', () => app.renameBone(o, i, name.value));
    const parent = h('select', { class: 'text' }, h('option', { value: '-1' }, '(none)'), arm.bones.map((x, k) => (k === i ? null : h('option', { value: String(k), selected: b.parent === k }, x.name)))) as HTMLSelectElement;
    parent.addEventListener('change', () => app.setBoneParent(o, i, +parent.value));
    const roll = h('input', { class: 'num', type: 'text', inputmode: 'decimal', value: fmt(deg(b.roll), 1) }) as HTMLInputElement;
    roll.addEventListener('change', () => { const v = parseFloat(roll.value); if (isFinite(v)) app.setBoneProp(o, i, 'Bone roll', (x) => (x.roll = rad(v))); });
    out.append(
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Name'), name),
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Parent'), parent),
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Roll°'), roll),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: b.deform, onchange: (e: Event) => app.setBoneProp(o, i, 'Bone deform', (x) => (x.deform = (e.target as HTMLInputElement).checked)) }), 'Deforms the mesh'),
      b.gen ? h('div', { class: 'note' }, 'Generated control · refreshed by Rig → Generate controls') : h('div', { class: 'row seg' }, h('span', { class: 'vlabel', tip: 'Like Rigify: tag the first bone of a 3-bone limb (upper, lower, hand/foot), then Rig → Generate controls' }, 'Rig type'),
        ([[null, 'None'], ['arm', 'Arm'], ['leg', 'Leg']] as [('arm' | 'leg' | null), string][]).map(([t, l]) => h('button', { class: `segbtn${(b.rigType ?? null) === t ? ' on' : ''}`, onclick: () => app.setBoneRigType(o, i, t) }, l))),
    );
    if (app.mode === 'pose') out.append(h('div', { class: 'row' }, h('button', { class: 'tiny', onclick: () => app.clearPose() }, 'Clear selected'), h('button', { class: 'tiny', onclick: () => app.clearPose(true) }, 'Clear all')));
    // inverse kinematics
    out.append(h('h3', {}, 'Inverse kinematics'));
    const ik = b.ik;
    if (!ik) {
      out.append(
        h('div', { class: 'note' }, 'IK makes this bone\'s tip reach for a target bone, bending the bones above it.'),
        h('div', { class: 'row' },
          h('button', { class: 'tiny', onclick: () => app.addIKTarget(o, i) }, 'Add IK + target bone'),
          h('button', { class: 'tiny', onclick: () => app.setBoneIK(o, i, {}) }, 'Add IK')),
      );
    } else {
      const boneSel = (cur: number, set: (v: number) => void, none: string) => {
        const el = h('select', { class: 'text' }, h('option', { value: '-1' }, none), arm.bones.map((x, k) => (k === i ? null : h('option', { value: String(k), selected: cur === k }, x.name)))) as HTMLSelectElement;
        el.addEventListener('change', () => set(+el.value));
        return el;
      };
      const pa = h('input', { class: 'num', type: 'text', inputmode: 'decimal', value: fmt(deg(ik.poleAngle), 1) }) as HTMLInputElement;
      pa.addEventListener('change', () => { const v = parseFloat(pa.value); if (isFinite(v)) app.setBoneIK(o, i, { poleAngle: rad(v) }); });
      out.append(...[
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: ik.enabled, onchange: (e: Event) => app.setBoneIK(o, i, { enabled: (e.target as HTMLInputElement).checked }) }), 'Enabled'),
        h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Target'), boneSel(ik.target, (v) => app.setBoneIK(o, i, { target: v }), '(choose a bone)')),
        h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Chain'),
          h('button', { class: 'mbtn small', tip: 'Fewer bones', onclick: () => app.setBoneIK(o, i, { chain: Math.max(1, (ik.chain || rig.ikChain(arm, i).length) - 1) }) }, icon('minus', 14)),
          h('span', { class: 'pval' }, ik.chain ? `${ik.chain} bone${ik.chain > 1 ? 's' : ''}` : 'to root'),
          h('button', { class: 'mbtn small', tip: 'More bones', onclick: () => app.setBoneIK(o, i, { chain: Math.min(arm.bones.length, (ik.chain || rig.ikChain(arm, i).length) + 1) }) }, icon('plus', 14))),
        h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Pole'), boneSel(ik.pole, (v) => app.setBoneIK(o, i, { pole: v }), '(none)')),
        ik.pole >= 0 ? h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Pole°'), pa) : null,
        ik.target >= 0 && !rig.validIK(arm, i) ? h('div', { class: 'note' }, 'The target is moved by this chain, so IK is off. Use an unparented control bone.') : null,
        h('div', { class: 'row' }, h('button', { class: 'tiny', onclick: () => app.setBoneIK(o, i, null) }, 'Remove IK')),
      ].filter((n): n is HTMLDivElement | HTMLLabelElement => !!n));
    }
    return out;
  }

  /** Weight mode: which bone group to paint, plus brush details. */
  private weightSection() {
    const app = this.app, w = app.wbrush;
    const groups = app.weightGroups();
    const list = h('div', { class: 'outliner' }, groups.length ? groups.map((g) => h('div', { class: `orow${g === app.weightGroup ? ' sel act' : ''}`, onclick: () => app.setWeightGroup(g) }, h('span', { class: 'oname' }, g))) : h('div', { class: 'note' }, 'Bind this mesh to an armature (Object mode → Rig) to get one group per bone.'));
    const check = (label: string, v: boolean, set: (x: boolean) => void) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v, onchange: (e: Event) => { set((e.target as HTMLInputElement).checked); this.renderRail(); } }), label);
    return h('section', { class: 'psec' }, h('h3', {}, 'Weights'), list,
      h('div', { class: 'row seg' }, h('span', { class: 'vlabel' }, 'Falloff'), (['smooth', 'sphere', 'sharp', 'linear'] as const).map((f) => h('button', { class: `segbtn${w.falloff === f ? ' on' : ''}`, onclick: () => { w.falloff = f; this.renderPanel(); } }, f))),
      check('Pen pressure → strength', w.pressureStrength, (x) => (w.pressureStrength = x)),
      check('X symmetry (paints the .L / .R partner)', w.symmetryX, (x) => (w.symmetryX = x)),
      h('div', { class: 'row' },
        h('button', { class: 'tiny', onclick: () => app.autoWeightsActive() }, 'Automatic weights'),
        h('button', { class: 'tiny', onclick: () => app.normalizeWeights() }, 'Normalize')),
      h('div', { class: 'note' }, 'The exported skin keeps the 4 strongest bones per vertex, normalised.'),
    );
  }

  private brushSection() {
    const app = this.app, b = app.brush;
    const row = (label: string, el: Node) => h('div', { class: 'row' }, h('span', { class: 'vlabel' }, label), el);
    const range = (v: number, min: number, max: number, step: number, set: (x: number) => void) => {
      const r = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(v) }) as HTMLInputElement;
      r.addEventListener('input', () => { set(+r.value); this.renderEditBar(); app.vp.requestRender(); });
      return r;
    };
    const check = (label: string, v: boolean, set: (x: boolean) => void) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v, onchange: (e: Event) => { set((e.target as HTMLInputElement).checked); this.renderRail(); } }), label);
    return h('section', { class: 'psec' }, h('h3', {}, `Brush · ${BRUSHES.find((x) => x.type === b.type)!.label}`),
      row('Radius', range(b.radius, 5, 300, 1, (x) => (b.radius = x))),
      row('Strength', range(b.strength, 0.01, 1, 0.01, (x) => (b.strength = x))),
      row('Falloff', h('div', { class: 'seg' }, (['smooth', 'sphere', 'sharp', 'linear'] as const).map((f) => h('button', { class: `segbtn${b.falloff === f ? ' on' : ''}`, onclick: () => { b.falloff = f; this.renderPanel(); } }, f)))),
      check('Pen pressure → strength', b.pressureStrength, (x) => (b.pressureStrength = x)),
      check('Pen pressure → radius', b.pressureRadius, (x) => (b.pressureRadius = x)),
      check('X symmetry', b.symmetryX, (x) => (b.symmetryX = x)),
      check('Dynamic topology (add detail while sculpting)', b.dyntopo, (x) => { b.dyntopo = x; this.renderEditBar(); }),
      row('Detail px', range(b.detail, 2, 40, 1, (x) => (b.detail = x))),
      check('Invert (subtract)', b.invert, (x) => (b.invert = x)),
    );
  }

  private async loadTexture() {
    const f = await openFile('image/*');
    if (!f) return;
    this.setTexture(await readAsDataURL(f));
  }

  private async addReference() {
    const f = await openFile('image/*');
    if (!f) return;
    const url = await readAsDataURL(f);
    const img = new Image();
    img.onload = () => this.app.addReferenceImage(url, img.naturalWidth / Math.max(1, img.naturalHeight), f.name.replace(/\.[^.]+$/, ''));
    img.onerror = () => this.app.status('Could not read that image');
    img.src = url;
  }

  private setTexture(url: string | null) {
    const a = this.app.active;
    if (!a) return;
    this.app.record(url ? 'Load texture' : 'Remove texture');
    a.material.texture = url;
    if (url) this.app.vp.settings.checker = false;
    this.app.changed();
    this.renderRail();
  }

  /* ================================================================ dialogs */
  private settingsDialog() {
    const app = this.app, s = app.settings, g = app.gestures.settings;
    const seg = <T extends string>(opts: [T, string][], cur: T, set: (v: T) => void) => {
      const box = h('div', { class: 'seg' });
      const draw = (c: T) => { clear(box); box.append(...opts.map(([v, l]) => h('button', { class: `segbtn${c === v ? ' on' : ''}`, onclick: () => { set(v); draw(v); } }, l))); };
      draw(cur);
      return box;
    };
    const check = (label: string, v: boolean, set: (x: boolean) => void) => h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v, onchange: (e: Event) => set((e.target as HTMLInputElement).checked) }), label);
    const num = (label: string, v: number, set: (x: number) => void) => {
      const i = h('input', { class: 'num', type: 'text', inputmode: 'decimal', value: String(v) }) as HTMLInputElement;
      i.addEventListener('change', () => { const x = parseFloat(i.value); if (isFinite(x) && x > 0) set(x); });
      return h('div', { class: 'row' }, h('span', { class: 'vlabel wide' }, label), i);
    };
    // appearance: hue + tint (live)
    const hue = h('input', { type: 'range', class: 'hue-slider', min: '0', max: '359', step: '1', value: String(this.theme.hue), 'aria-label': 'Hue' }) as HTMLInputElement;
    const tint = h('input', { type: 'range', class: 'tint-slider', min: '0', max: '1', step: '0.05', value: String(this.theme.tint), 'aria-label': 'Tint' }) as HTMLInputElement;
    const swatches = h('div', { class: 'swatches' });
    const drawSwatches = () => {
      clear(swatches);
      swatches.append(...HUE_PRESETS.map((hv) => h('button', { class: `swatch${this.theme.hue === hv && this.theme.tint > 0 ? ' on' : ''}`, tip: `Hue ${hv}°`, style: `background:hsl(${hv} 85% 62%)`, onclick: () => { hue.value = String(hv); if (+tint.value === 0) tint.value = '1'; upd(); } })),
        h('button', { class: `swatch${this.theme.tint === 0 ? ' on' : ''}`, tip: 'Neutral grey', style: 'background:hsl(0 0% 62%)', onclick: () => { tint.value = '0'; upd(); } }));
    };
    const upd = () => { this.setTheme({ hue: +hue.value, tint: +tint.value }); drawSwatches(); };
    hue.addEventListener('input', upd);
    tint.addEventListener('input', upd);
    drawSwatches();
    const preview = h('div', { class: 'preview-row' }, ...['--bg', '--bg2', '--bg3', '--bg4', '--fg2', '--accent'].map((v) => h('span', { style: `background:var(${v})` })));
    const body = h('div', { class: 'settings' },
      h('h4', {}, 'Appearance'),
      h('p', { class: 'note' }, 'The interface is monochrome in one hue of your choice. Axis colours, destructive actions, seams and selection keep their functional colours.'),
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Hue'), hue),
      h('div', { class: 'row' }, h('span', { class: 'vlabel' }, 'Tint'), tint),
      swatches,
      preview,
      h('div', { class: 'row' }, h('button', { class: 'tiny', onclick: () => { hue.value = String(DEFAULT_THEME.hue); tint.value = String(DEFAULT_THEME.tint); upd(); } }, 'Reset to default')),
      h('h4', {}, 'Stylus & touch'),
      h('div', { class: 'row' }, h('span', { class: 'vlabel wide' }, 'Palm rejection'), seg([['auto', 'Auto'], ['on', 'Pen only'], ['off', 'Off']], g.palmRejection, (v) => { g.palmRejection = v; s.palmRejection = v; if (v === 'off' || v === 'auto') app.gestures.resetPen(); this.renderStatus(); this.saveInputSettings(); })),
      h('p', { class: 'note' }, 'Auto: once an active pen is used, fingers only navigate (orbit / pan / zoom) and the pen does all editing. Pen barrel button drag orbits.'),
      check('Touch acts like a pen (1 finger edits, 2 fingers navigate)', g.touchAsPen, (x) => { g.touchAsPen = x; this.saveInputSettings(); this.renderEditBar(); this.renderStatus(); }),
      h('p', { class: 'note' }, 'Turn this on if your stylus is reported as a finger: the pen then taps, box-selects, moves and sculpts like a real pen.'),
      h('div', { class: 'row' }, h('span', { class: 'vlabel wide' }, 'Pen detection'), seg([['auto', 'Auto'], ['thin', 'Thin contact = pen']], g.stylusDetect, (v) => { g.stylusDetect = v; this.saveInputSettings(); })),
      h('p', { class: 'note' }, 'Use "Thin contact = pen" only if the stylus test shows your pen arriving as a finger.'),
      h('div', { class: 'row' },
        h('button', { class: 'tiny', onclick: () => openInputTest(this.app, () => this.saveInputSettings()) }, 'Open stylus & touch test'),
        h('button', { class: 'tiny', onclick: () => { this.app.autosave().finally(() => { location.href = location.pathname + '?stylustest'; }); } }, 'Test without 3D view')),
      check('One-finger drag on empty space orbits', s.touchOrbit, (x) => (s.touchOrbit = x)),
      check('Drag vertices / selected elements directly', s.tweak, (x) => (s.tweak = x)),
      check('Left-handed layout (tools on the right)', s.leftHanded, (x) => { s.leftHanded = x; this.renderAll(); }),
      h('h4', {}, 'Performance'),
      (() => {
        const perf = loadPerf();
        const opts: [number, string][] = [[1, '1×'], [1.25, '1.25×'], [1.5, '1.5×'], [2, '2×'], [3, 'Max']];
        return h('div', {},
          h('div', { class: 'row' }, h('span', { class: 'vlabel wide' }, '3D resolution'), seg(opts.map(([v, l]) => [String(v), l] as [string, string]), String(perf.maxDpr), (v) => { perf.maxDpr = +v; savePerf(perf); app.maxDpr = perf.maxDpr; app.resize(); })),
          h('p', { class: 'note' }, `Caps the 3D view's pixel density (this screen: ${(window.devicePixelRatio || 1).toFixed(2)}×). Lower is smoother on mid-range phones and saves battery.`),
          check('Anti-aliasing (smooth edges; applies after restarting the app)', perf.antialias, (x) => { perf.antialias = x; savePerf(perf); }),
        );
      })(),
      h('h4', {}, 'Snapping increments'),
      num('Move (units)', s.snap.move, (x) => (s.snap.move = x)),
      num('Rotate (degrees)', s.snap.rotate, (x) => (s.snap.rotate = x)),
      num('Scale (factor)', s.snap.scale, (x) => (s.snap.scale = x)),
    );
    dialog('Settings', body);
  }

  private helpDialog() {
    const rows: [string, string][] = [
      ['Long-press any icon', 'Shows its name (hover with a pen or mouse works too)'],
      ['Touch: tap', 'Select (replace / add / remove chips choose how)'],
      ['Touch: double-tap', 'Object → enter Edit · Edge → loop · Vertex/face → linked'],
      ['Touch: drag empty', 'Orbit'],
      ['Touch: drag vertex', 'Move it (tweak)'],
      ['Touch: hold, then drag', 'Box select'],
      ['Two fingers', 'Pinch zoom + pan'],
      ['Two-finger tap / three', 'Undo / redo'],
      ['Pen: tap / drag', 'Select / box select or tweak'],
      ['Pen: barrel button drag', 'Orbit'],
      ['Pen: pressure', 'Sculpt strength (and radius, optional)'],
      ['Pen hover', 'Pre-highlight, brush cursor, loop-cut preview'],
      ['Transform buttons', 'Then drag anywhere; X/Y/Z chips constrain; ✓ confirms'],
      ['Proportional', 'Chip or O toggles; while moving use −/+ in the bar, the mouse wheel or [ ]'],
      ['Knife', 'Drag a straight line across faces; repeat for more cuts'],
      ['UV pins & live unwrap', 'UV mode: pin points (red squares), Unwrap keeps them · with Live unwrap on, dragging pins or editing seams re-solves the island · Stretch shows distortion (blue none → red)'],
      ['Remesh / decimate', 'Modifiers in the panel, or one-shot from the globe menu (Object & Sculpt rail, Edit → Mesh tools)'],
      ['Paint: views', 'Split, 2D-only or 3D-only from the layout chip. Paint on the model or on the flat texture'],
      ['Paint: 2D canvas', 'One finger / pen paints · two fingers pan + zoom · barrel button or middle mouse pans'],
      ['Paint: pixel art', 'Turn on Pixel art for a crisp pixel grid; the pixel pencil has pixel-perfect lines and dither'],
      ['Paint: layers', 'Layers button on the rail: blend modes, opacity, alpha lock, merge, reorder'],
      ['Paint keys', 'B brush · P pencil · E eraser · G fill · I picker · S smudge · L line · U rect · O ellipse · D gradient · M select · V move · X swap colours · [ ] size · Esc deselect'],
      ['Modifiers', 'Mirror, Subdivision, Array, Solidify, Simple deform, Smooth, Wave, Boolean, Remesh, Decimate; ↑ reorders'],
      ['Pencil sketch → 3D', 'Object rail → Draw shape (outline with an arrow) → Pencil: sketch any number of strokes like a grease pencil (pen pressure sets the width, closed loops fill, the eraser cuts) · orbit to see the sketch on its plane · ✓ extrudes it: set Depth, Thickness (line width), Smooth and Both sides · undo removes the last stroke'],
      ['Draw shape & extrude', 'Polygon (tap the corners), Rectangle or Circle on the Ground, facing the View, or on an object’s Surface · then drag to set the depth; Taper, Smooth / Round / Segments and Both sides are in the bar · on a surface, Result = cut makes a hole or pocket, union grows a boss · Snap chip snaps corners to the grid · 2 fingers pan/zoom while drawing'],
      ['Booleans (CAD)', 'Select the cutter(s), then the object to cut last · Boolean menu (two squares) → Difference / Union / Intersect, or Live boolean to keep it editable (cutters turn into wireframes you can still move)'],
      ['Slice / parts', 'Slice button cuts along X/Y/Z at any position, keeps either half or both, caps the cut · Separate parts splits pieces into objects · Measure shows size, area and volume'],
      ['Edit-mode boolean', 'Mesh tools → Boolean with selection: the selected faces cut (or merge with) the rest of the mesh'],
      ['Size', 'Object panel → Size sets exact dimensions (scales the object)'],
      ['Spin / poke', 'Edit → Mesh tools. Spin sweeps the selected edges around the object origin (lathe)'],
      ['Auto-rig', 'Select a character → Rig → Auto-rig: pick Human / Quadruped / Bird / Snake / Tentacle / Prop; it fits, adds IK controls and binds'],
      ['Rig controls', 'Pose mode panel: IK/FK per limb (snaps), mirror posing, copy / paste flipped pose, animation presets (walk, run, idle, jump, wave…)'],
      ['Pose keys', 'Ctrl+C / Ctrl+V copy / paste pose · Ctrl+Shift+V paste flipped · Shift+M select mirror · Shift+K key whole rig'],
      ['Rigging', 'Add → Armature · Edit mode: select a joint, Extrude (E) grows a bone · select mesh + armature, Rig → Bind'],
      ['Pose / weights', 'Pose mode: drag a bone to rotate it · Weight mode paints the chosen bone (blue 0 → red 1)'],
      ['Animation', 'Pose mode timeline: drag to scrub, ◆ keys selected bones, auto-key keys every confirmed pose change · the film button manages actions (clips), range and fps'],
      ['IK', 'Panel → Inverse kinematics → "Add IK + target bone", then move the target bone in Pose mode'],
      ['Animation keys', 'I key · Alt+I delete key · Space play · ←/→ frame · ↑/↓ next/previous key · Alt+R clear pose'],
      ['Keys', 'Tab edit · G/R/S + X/Y/Z · Alt+S shrink/fatten · E extrude · I inset · Ctrl+B bevel · K knife · O proportional · Ctrl+R loop cut · M merge · F fill · J connect · L linked · U unwrap · A all · X delete · Shift+D duplicate · Ctrl+Z undo'],
      ['Mouse', 'Left select/box · Middle orbit · Shift+Middle / Right pan · Wheel zoom'],
    ];
    dialog('Gestures & shortcuts', h('table', { class: 'help' }, rows.map(([a, b]) => h('tr', {}, h('td', {}, a), h('td', {}, b)))));
  }
}

function stamp() {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}
