import * as THREE from 'three';
import { Scene, SceneObject, evalContext, meshToArmature, objMatrix } from './core/scene';
import { boolean as csgBoolean, slice as csgSlice, BoolOp, BOOL_LABEL, nonManifoldEdges, meshVolume, meshArea } from './core/csg';
import * as rig from './core/armature';
import * as rigT from './core/rigTemplates';
import { makePreset, PresetId } from './core/animPresets';
import { autoWeights, mirrorWeightsX, topInfluences } from './core/skin';
import { WeightStroke, WeightBrush, defaultWeightBrush } from './modes/weightPaint';
import { History } from './core/history';
import { Mesh, SelectMode, ekey, parseKey } from './core/mesh';
import * as ops from './core/ops';
import * as uvOps from './core/uv';
import { createPrimitive, PrimitiveType, PRIMITIVES } from './core/primitives';
import { evaluate, newModifier, ModifierType } from './core/modifiers';
import { V2, V3 } from './core/vec';
import { ShapeKind, SHAPE_LABEL, chaikin, dedupe, rectOutline, circleOutline, extrudeOutline, signedArea2, selfIntersects } from './core/shape';
import { SketchStroke, sketchRegions, extrudeRegions, strokeBounds, Region } from './core/sketch';
import { Viewport, AppMode, v3 } from './render/viewport';
import { Gizmo, GizmoKind, GizmoHandle, segDist } from './render/overlay';
import { Gestures, PInfo, ToolHandler } from './input';
import { TransformSession, TKind, Axis, vertTarget, objTarget, boneTarget, boneTargetBones, Snap, Falloff, buildProp, setPropRadius } from './modes/transform';
import { bevel as bevelOp } from './core/bevel';
import { remesh, RemeshMode, RemeshInfo, defaultRemeshSize } from './core/remesh';
import { decimate, DecimateMode, unsubdivide } from './core/decimate';
import { SculptStroke, BrushSettings, defaultBrush } from './modes/sculpt';
import { kvGet, kvSet, kvDel, kvKeys } from './io/files';
import { Painter } from './modes/paint';
import { PAINT_TOOLS } from './modes/paint';

export type SelOp = 'set' | 'add' | 'sub';
export type EditTool = 'select' | 'loopcut' | 'knife';
/** Where the Draw shape tool puts its outline. */
export type ShapePlane = 'ground' | 'view' | 'surface';
export const SHAPE_PLANE_LABEL: Record<ShapePlane, string> = { ground: 'Ground', view: 'View', surface: 'Surface' };

interface DrawPlane { o: THREE.Vector3; u: THREE.Vector3; v: THREE.Vector3; n: THREE.Vector3; host: SceneObject | null }
/** A shape being drawn: poly = corners, rect = two corners, circle = centre + rim point (plane coords). */
interface ShapeDraft { plane: DrawPlane; kind: ShapeKind; pts: V2[]; cursor: V2 | null }
/** Grease-pencil style sketch: any number of strokes on one plane, extruded together. */
export interface Sketch { plane: DrawPlane; strokes: SketchStroke[] }

export interface Settings {
  mirrorX: boolean;
  snap: Snap;
  gizmo: GizmoKind;
  tweak: boolean;
  palmRejection: 'auto' | 'on' | 'off';
  touchOrbit: boolean;
  panelOpen: boolean;
  leftHanded: boolean;
  proportional: { enabled: boolean; falloff: Falloff; radius: number };
  /** Re-solve UV islands while pins move or seams change. */
  liveUnwrap: boolean;
}

export interface ParamDef {
  name: string; value: number; min: number; max: number; step: number; drag: number; int?: boolean;
  /** Named values (index = value): shown instead of the number, and tapping the value cycles them. */
  choices?: string[];
}

export type Modal =
  | { kind: 'transform'; session: TransformSession; flavor: 'button' | 'drag' | 'key'; label: string; onCancel?: () => void; onConfirm?: () => void }
  | { kind: 'param'; label: string; params: ParamDef[]; run: (v: number[]) => void; onCancel: () => void; heavy?: boolean; flush?: () => void };

type Listener = () => void;

export class App {
  scene = new Scene();
  history: History;
  vp: Viewport;
  gestures: Gestures;
  gizmo = new Gizmo();
  overlay: CanvasRenderingContext2D;
  mode: AppMode = 'object';
  selectMode: SelectMode = 'vert';
  selOp: SelOp = 'set';
  tool: EditTool = 'select';
  /** Object mode: drags draw a 2D outline that is then extruded. */
  shapeTool = false;
  shapeOpts: { kind: ShapeKind; plane: ShapePlane } = { kind: 'pencil', plane: 'ground' };
  draft: ShapeDraft | null = null;
  /** The pencil sketch (kept while the tool is off, until extruded or cleared). */
  sketch: Sketch | null = null;
  /** Pencil: line width in screen pixels, eraser, pen pressure → width. */
  pencil = { width: 8, erase: false, pressure: true };
  private sketchCanvas: HTMLCanvasElement | null = null;
  brush: BrushSettings = defaultBrush();
  wbrush: WeightBrush = defaultWeightBrush();
  /** Vertex group (bone name) painted in weight mode. */
  weightGroup: string | null = null;
  /** Timeline */
  frame = 1;
  playing = false;
  autoKey = false;
  private playStart = 0;
  private playFrom = 1;
  modal: Modal | null = null;
  settings: Settings = {
    mirrorX: false,
    snap: { enabled: false, move: 0.25, rotate: 15, scale: 0.1 },
    gizmo: 'move',
    tweak: true,
    palmRejection: 'auto',
    touchOrbit: true,
    panelOpen: false,
    leftHanded: false,
    proportional: { enabled: false, falloff: 'smooth', radius: 1 },
    liveUnwrap: false,
  };
  hover: { x: number; y: number; type: PInfo['type'] } | null = null;
  private box: { x0: number; y0: number; x1: number; y1: number } | null = null;
  private activeHandle: GizmoHandle | null = null;
  private loopPreview: [V3, V3][] | null = null;
  private knifeLine: { x0: number; y0: number; x1: number; y1: number; hits: { x: number; y: number }[] } | null = null;
  private preselect: { kind: 'vert' | 'edge' | 'face'; id: number | string } | null = null;
  private listeners = new Map<string, Set<Listener>>();
  private keyInvert = false;
  statusText = '';
  private statusTimer = 0;
  private autosaveTimer = 0;
  /** Set by the UV editor when present. */
  uvRedraw: () => void = () => {};
  /** Set by the 2D texture editor when present. */
  paintRedraw: () => void = () => {};
  painter: Painter;
  /** Cap on the 3D view's pixel ratio (performance setting). */
  maxDpr = 2;
  /** Layer versions already written to IndexedDB (incremental autosave). */
  private savedLayers = new Map<string, number>();
  private layerKeysCleaned = false;

  constructor(canvas: HTMLCanvasElement, private overlayCanvas: HTMLCanvasElement, private container: HTMLElement, opts: { antialias?: boolean } = {}) {
    this.vp = new Viewport(canvas, opts);
    this.painter = new Painter(this);
    this.vp.imageTexture = (o) => { const d = this.scene.imageOf(o); return d ? this.painter.store.texture(d) : null; };
    this.vp.onBeforeRender = () => this.painter.store.flushAll(this.scene.usedImages());
    this.overlay = overlayCanvas.getContext('2d')!;
    this.history = new History(this.scene, () => this.mode);
    this.history.onChange = () => this.emit('history');
    this.vp.onAfterRender = () => this.drawOverlay();
    this.gestures = new Gestures(container, {
      beginTool: (x, y, p) => this.beginTool(x, y, p),
      beginBox: (x, y, p) => this.beginBox(x, y, p),
      tap: (x, y, p, c) => this.tap(x, y, p, c),
      hover: (x, y, p) => this.onHover(x, y, p),
      orbit: (dx, dy) => { this.vp.cam.orbit(dx, dy); this.redraw(); },
      pan: (dx, dy) => { this.vp.cam.pan(dx, dy, this.vp.height); this.redraw(); },
      zoom: (f, x, y) => this.zoomAt(f, x, y),
      undo: () => this.undo(),
      redo: () => this.redo(),
      touchDragOrbits: () => this.settings.touchOrbit,
    });
    window.addEventListener('keydown', (e) => this.onKey(e));
    window.addEventListener('keyup', (e) => { if (e.key === 'Control') this.keyInvert = false; });
  }

  /* ================================================================ events */
  on(evt: string, fn: Listener) { (this.listeners.get(evt) ?? this.listeners.set(evt, new Set()).get(evt)!).add(fn); }
  emit(evt: string) { this.listeners.get(evt)?.forEach((f) => f()); if (evt !== 'any') this.listeners.get('any')?.forEach((f) => f()); }

  /** Re-sync 3D + overlays after any change. */
  /** True while a sculpt stroke is in progress. */
  stroking = false;

  redraw() {
    this.vp.deferHeavy = !!this.modal || this.stroking;
    this.vp.sync(this.scene, this.mode);
    this.uvRedraw();
  }

  /** Scene data changed: redraw, notify UI, schedule autosave. */
  changed() {
    this.redraw();
    this.emit('change');
    this.scheduleAutosave();
  }

  scheduleAutosave(ms = 1500) {
    clearTimeout(this.autosaveTimer);
    this.autosaveTimer = window.setTimeout(() => this.autosave(), ms);
  }

  /**
   * Texture pixels changed. `structural`: size / layers changed (texture objects are rebuilt).
   * `notify`: tell the UI and autosave (skipped for the many updates during a stroke).
   */
  paintChanged(structural = false, notify = true) {
    if (structural) this.redraw(); else this.vp.requestRender();
    this.paintRedraw();
    if (notify) { this.emit('paint'); this.scheduleAutosave(2500); }
  }

  status(text: string, ms = 2500) {
    this.statusText = text;
    this.emit('status');
    clearTimeout(this.statusTimer);
    if (ms > 0) this.statusTimer = window.setTimeout(() => { this.statusText = ''; this.emit('status'); }, ms);
  }

  resize() {
    const r = this.container.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, this.maxDpr);
    this.vp.resize(r.width, r.height, dpr);
    this.overlayCanvas.width = Math.round(r.width * dpr);
    this.overlayCanvas.height = Math.round(r.height * dpr);
    this.overlayCanvas.style.width = `${r.width}px`;
    this.overlayCanvas.style.height = `${r.height}px`;
    this.redraw();
  }

  get active(): SceneObject | null { return this.scene.active; }
  get editObj(): SceneObject | null { return this.isEditLike ? this.scene.active : null; }
  get isEditLike() { return this.mode === 'edit' || this.mode === 'uv'; }
  /** Active object when it is an armature. */
  get armObj(): SceneObject | null { return this.active?.armature ? this.active : null; }
  /** Edit-mode picking sees through surfaces (x-ray, or bones that sit inside meshes). */
  private get seeThrough() { return this.vp.settings.xray || !!this.editObj?.armature; }

  /* ================================================================ persistence */
  private saving = false;
  async autosave() {
    if (this.saving) { this.scheduleAutosave(800); return; }
    if (this.stroking) { this.scheduleAutosave(800); return; }
    this.saving = true;
    try {
      const json = this.scene.toJSON();
      // pixels of changed layers only (raw buffers: no PNG encoding on the device)
      const alive = new Set<string>();
      for (const d of this.scene.usedImages()) for (const l of d.layers) {
        alive.add(l.id);
        if (this.savedLayers.get(l.id) === l.version) continue;
        await kvSet(`layer:${l.id}`, { w: d.width, h: d.height, data: l.data.slice() });
        this.savedLayers.set(l.id, l.version);
      }
      await kvSet('autosave', json);
      // forget layers that are gone
      if (!this.layerKeysCleaned) { this.layerKeysCleaned = true; for (const k of await kvKeys()) if (k.startsWith('layer:')) this.savedLayers.set(k.slice(6), this.savedLayers.get(k.slice(6)) ?? -1); }
      for (const id of [...this.savedLayers.keys()]) if (!alive.has(id)) { await kvDel(`layer:${id}`); this.savedLayers.delete(id); }
    } finally { this.saving = false; }
  }

  async restore(): Promise<boolean> {
    const j = await kvGet<ReturnType<Scene['toJSON']>>('autosave');
    if (!j || !j.objects) return false;
    try {
      const px = new Map<string, Uint8ClampedArray>();
      for (const m of j.images ?? []) for (const l of m.layers) {
        const rec = await kvGet<{ w: number; h: number; data: Uint8ClampedArray }>(`layer:${l.id}`);
        if (rec?.data) px.set(l.id, rec.data);
      }
      this.scene.load(j, (id) => px.get(id));
      for (const d of this.scene.images.values()) for (const l of d.layers) if (px.has(l.id)) this.savedLayers.set(l.id, l.version);
    } catch { return false; }
    this.mode = 'object';
    this.history.clear();
    this.changed();
    return true;
  }

  newScene(withCube = true) {
    this.cancelModal();
    this.scene.objects = [];
    this.scene.selected.clear();
    this.scene.activeId = null;
    this.scene.images.clear();
    this.sketch = null;
    this.mode = 'object';
    if (withCube) this.scene.add(new SceneObject('Cube', createPrimitive('cube')));
    this.history.clear();
    this.vp.cam.target.set(0, 0, 0); this.vp.cam.distance = 9; this.vp.cam.yaw = Math.PI / 4; this.vp.cam.pitch = -0.5;
    this.emit('mode');
    this.changed();
  }

  loadProject(json: any, layerData: (id: string) => Uint8ClampedArray | null | undefined = () => null) {
    if (json?.format !== 'polygons-otg') throw new Error('Not a Polygons OTG project');
    this.cancelModal();
    this.sketch = null;
    this.scene.load(json, layerData);
    this.mode = 'object';
    this.history.clear();
    this.emit('mode');
    this.changed();
    this.frameAll();
  }

  /* ================================================================ undo */
  /** Snapshot before an operation. */
  record(label: string) { this.history.push(label); }

  undo() {
    if (this.modal) { this.cancelModal(); return; }
    if (this.draft) { this.undoDraftPoint(); return; }
    if (this.sketch && this.shapeTool && this.mode === 'object') { this.undoStroke(); return; }
    const s = this.history.undo();
    if (s) { this.afterRestore(); this.status(`Undo ${s.label}`); }
  }
  redo() {
    if (this.modal) return;
    const s = this.history.redo();
    if (s) { this.afterRestore(); this.status(`Redo ${s.label}`); }
  }
  private afterRestore() {
    if (this.mode !== 'object') {
      const a = this.active;
      if (!a || ((this.mode === 'sculpt' || this.mode === 'weight' || this.mode === 'paint') && !a.mesh.faces.length) || (this.mode === 'pose' && !a.armature)) this.setMode('object');
    }
    this.changed();
  }
  /** Revert to the last snapshot without keeping a redo step (cancelled chained op). */
  private revertLast() {
    this.history.undo();
    // drop the redo entry that undo created
    (this.history as any).redoStack.pop();
    this.history.onChange();
    this.changed();
  }

  /* ================================================================ modes */
  setMode(m: AppMode) {
    if (m === this.mode) return;
    this.confirmModal();
    const a = this.active;
    if (m !== 'object') {
      if (!a) { this.status('Select an object first'); return; }
      if (m === 'sculpt' && !a.mesh.faces.length) { this.status('Sculpting needs a mesh with faces'); return; }
      if (a.armature && (m === 'sculpt' || m === 'uv' || m === 'weight' || m === 'paint')) { this.status('Armatures have Object, Edit and Pose modes'); return; }
      if (!a.armature && m === 'pose') { this.status('Pose mode is for armatures'); return; }
      if (m === 'weight' && !a.mesh.faces.length) { this.status('Weight painting needs a mesh with faces'); return; }
      if (m === 'paint' && !a.mesh.faces.length) { this.status('Texture painting needs a mesh with faces'); return; }
      this.scene.selected = new Set([a.id]);
      a.visible = true;
    }
    this.mode = m;
    this.tool = 'select';
    if (m !== 'object') { this.shapeTool = false; this.draft = null; }
    this.preselect = null;
    this.loopPreview = null;
    if (m === 'uv') this.vp.settings.checker = !a?.material.image && !a?.material.texture;
    if (m === 'paint') this.vp.settings.checker = false;
    this.painter.cursor3d = null;
    if (m === 'weight') this.ensureWeightGroup();
    if (a?.armature && m === 'edit') this.selectMode = this.selectMode === 'face' ? 'vert' : this.selectMode;
    this.emit('mode');
    this.changed();
  }

  toggleEdit() { this.setMode(this.mode === 'edit' ? 'object' : 'edit'); }

  setSelectMode(sm: SelectMode) {
    const a = this.editObj;
    if (a) {
      const m = a.mesh;
      if (sm === 'vert') m.flush('vert');
      else if (sm === 'edge') { if (this.selectMode === 'vert') m.flush('vert'); }
      else { if (this.selectMode !== 'face') { m.flush(this.selectMode === 'edge' ? 'edge' : 'vert'); } }
    }
    this.selectMode = sm;
    this.emit('mode');
    this.changed();
  }

  setTool(t: EditTool) { if (t !== 'select' && this.armGuard()) return; this.tool = t; this.loopPreview = null; this.emit('mode'); this.redraw(); }

  /* ================================================================ navigation */
  zoomAt(f: number, x: number, y: number) {
    if (this.modal?.kind === 'transform' && this.modal.session.target.kind === 'verts' && this.modal.session.target.prop && x >= 0 && !this.gestures.multiTouch) {
      this.scalePropRadius(1 / f);
      return;
    }
    const cam = this.vp.cam;
    const before = cam.distance;
    cam.distance = Math.min(2000, Math.max(0.02, cam.distance * f));
    // zoom toward the cursor
    if (x >= 0) {
      cam.update();
      const rc = this.vp.ray(x, y);
      const n = new THREE.Vector3().setFromMatrixColumn(cam.camera.matrixWorld, 2);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, cam.target);
      const p = new THREE.Vector3();
      if (rc.ray.intersectPlane(plane, p)) cam.target.lerp(p, 1 - cam.distance / before);
    }
    this.redraw();
  }

  frameSelected() {
    const box = new THREE.Box3();
    const a = this.active;
    if (this.isEditLike && a && a.mesh.selV.size) {
      const M = this.vp.objectMatrix(a);
      for (const v of a.mesh.selV) box.expandByPoint(v3(a.mesh.verts[v]).applyMatrix4(M));
    } else {
      const objs = this.scene.objects.filter((o) => this.scene.selected.has(o.id));
      for (const o of objs.length ? objs : this.scene.objects) this.expandBox(box, o);
    }
    if (box.isEmpty()) return this.frameAll();
    this.vp.frameBox(box);
    this.redraw();
  }

  frameAll() {
    const box = new THREE.Box3();
    for (const o of this.scene.objects) this.expandBox(box, o);
    if (box.isEmpty()) box.set(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));
    this.vp.frameBox(box);
    this.redraw();
  }

  private expandBox(box: THREE.Box3, o: SceneObject) {
    const M = this.vp.objectMatrix(o);
    for (const p of o.mesh.verts) box.expandByPoint(v3(p).applyMatrix4(M));
  }

  setView(v: 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom') { this.vp.cam.setView(v); this.redraw(); }

  /** Turn smoothly to a standard view (orientation gizmo). */
  animateView(v: 'front' | 'back' | 'left' | 'right' | 'top' | 'bottom') {
    const cam = this.vp.cam;
    const from = { yaw: cam.yaw, pitch: cam.pitch };
    cam.setView(v);
    const to = { yaw: cam.yaw, pitch: cam.pitch };
    cam.yaw = from.yaw; cam.pitch = from.pitch;
    let dy = (to.yaw - from.yaw) % (Math.PI * 2);
    if (dy > Math.PI) dy -= Math.PI * 2;
    if (dy < -Math.PI) dy += Math.PI * 2;
    const t0 = performance.now(), dur = 220;
    const step = () => {
      const t = Math.min(1, (performance.now() - t0) / dur);
      const e = t * t * (3 - 2 * t);
      cam.yaw = from.yaw + dy * e;
      cam.pitch = from.pitch + (to.pitch - from.pitch) * e;
      this.redraw();
      if (t < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  /** Extra drawing after each render (orientation gizmo). */
  afterOverlay: () => void = () => {};
  toggleOrtho() { this.vp.cam.ortho = !this.vp.cam.ortho; this.emit('mode'); this.redraw(); }

  /* ================================================================ pivot & selection info */
  selectionPivot(): THREE.Vector3 | null {
    const a = this.active;
    if (this.isEditLike && a) {
      const vs = ops.selectedVerts(a.mesh);
      if (!vs.length) return null;
      const M = this.vp.objectMatrix(a);
      const box = new THREE.Box3();
      for (const v of vs) box.expandByPoint(v3(a.mesh.verts[v]).applyMatrix4(M));
      return box.getCenter(new THREE.Vector3());
    }
    if (this.mode === 'pose') {
      const o = this.armObj;
      if (!o || !o.armature!.selected.length) return null;
      const ends = this.vp.boneEndsWorld(o);
      const c = new THREE.Vector3();
      let n = 0;
      for (const b of o.armature!.selected) if (ends[b]) { c.add(ends[b][0]); n++; }
      return n ? c.divideScalar(n) : null;
    }
    if (this.mode === 'object') {
      const objs = this.selectedObjects();
      if (!objs.length) return null;
      const c = new THREE.Vector3();
      for (const o of objs) c.add(v3(o.position));
      return c.divideScalar(objs.length);
    }
    return null;
  }

  selectedObjects() { return this.scene.objects.filter((o) => this.scene.selected.has(o.id)); }

  /* ================================================================ transforms */
  startTransform(kind: TKind, flavor: 'button' | 'drag' | 'key' = 'button', axis: Axis = null, customAxis: V3 | null = null, opts: { label?: string; onCancel?: () => void; skipRecord?: boolean } = {}): TransformSession | null {
    this.confirmModal();
    const target = this.transformTarget();
    if (!target) { this.status('Nothing selected'); return null; }
    if (!opts.skipRecord) this.record(kind[0].toUpperCase() + kind.slice(1));
    let worldAxis = customAxis;
    if (customAxis && target.kind === 'verts') {
      const n = new THREE.Vector3(...customAxis).transformDirection(this.vp.objectMatrix(target.obj));
      worldAxis = [n.x, n.y, n.z];
    }
    const s = new TransformSession(kind, target, this.vp, this.settings.snap, { axis, customAxis: worldAxis });
    s.onChange = () => { this.redraw(); this.emit('modal'); };
    this.modal = { kind: 'transform', session: s, flavor, label: opts.label ?? kind, onCancel: opts.onCancel };
    if (flavor === 'key' && this.hover) s.beginDrag(this.hover.x, this.hover.y);
    this.emit('modal');
    this.redraw();
    return s;
  }

  private transformTarget() {
    const a = this.active;
    if (this.isEditLike && a) {
      const vs = ops.selectedVerts(a.mesh);
      if (!vs.length) return null;
      const t = vertTarget(a, vs, this.settings.mirrorX ? ops.mirrorMap(a.mesh) : null);
      const pr = this.settings.proportional;
      if (pr.enabled) t.prop = buildProp(a, vs, this.vp.objectMatrix(a), pr.radius, pr.falloff, pr.radius * 3);
      return t;
    }
    if (this.mode === 'pose') {
      const o = this.armObj;
      if (!o || !o.armature!.selected.length) return null;
      return boneTarget(o, o.armature!.selected.slice());
    }
    if (this.mode === 'object') {
      const objs = this.selectedObjects();
      if (!objs.length) return null;
      return objTarget(objs);
    }
    return null;
  }

  setModalAxis(a: Axis) {
    if (this.modal?.kind === 'transform') { this.modal.session.setAxis(a); this.emit('modal'); }
  }

  /** Scale the proportional-editing radius (live during a transform). */
  scalePropRadius(f: number) {
    const pr = this.settings.proportional;
    pr.radius = Math.min(1000, Math.max(0.001, pr.radius * f));
    const m = this.modal;
    if (m?.kind === 'transform' && m.session.target.kind === 'verts' && m.session.target.prop) {
      const t = m.session.target;
      if (pr.radius > t.prop!.maxRadius) {
        // distances were computed for a smaller radius: restore, recompute, re-apply
        m.session.cancel();
        t.prop = buildProp(t.obj, t.verts, this.vp.objectMatrix(t.obj), pr.radius, pr.falloff, pr.radius * 3);
      } else setPropRadius(t.prop!, pr.radius);
      m.session.apply();
    }
    this.emit('modal');
    this.vp.requestRender();
  }

  setPropFalloff(f: Falloff | 'off') {
    const pr = this.settings.proportional;
    if (f === 'off') pr.enabled = false; else { pr.enabled = true; pr.falloff = f; }
    this.emit('mode');
  }

  confirmModal() {
    const m = this.modal;
    if (!m) return;
    this.modal = null;
    this.activeHandle = null;
    if (m.kind === 'transform') {
      m.session.endDrag();
      m.onConfirm?.();
      const t = m.session.target;
      if (t.kind === 'bones' && this.autoKey) this.keyBones(t.obj, boneTargetBones(t));
    } else m.flush?.();
    this.emit('modal');
    this.changed();
  }

  cancelModal() {
    const m = this.modal;
    if (!m) return;
    this.modal = null;
    this.activeHandle = null;
    if (m.kind === 'transform') {
      m.session.cancel();
      if (m.onCancel) m.onCancel(); else this.history.cancelLast();
    } else m.onCancel();
    this.emit('modal');
    this.changed();
  }

  /**
   * Start a parametric op: values are re-applied on a fresh copy of the pre-op mesh.
   * `op` may return a new mesh (whole-mesh rebuilds like remesh) or mutate in place.
   * Heavy ops run deferred (so a busy message can paint) and only when a drag ends.
   */
  startParamOp(label: string, params: ParamDef[], op: (m: Mesh, v: number[]) => Mesh | void, opts: { heavy?: boolean; report?: (m: Mesh) => string } = {}) {
    const a = this.isEditLike ? this.editObj : this.active;
    if (!a || this.armGuard() || a.armature) return;
    this.confirmModal();
    this.record(label);
    const before = a.mesh.clone();
    let pending = 0;
    const doRun = (v: number[]) => {
      const m = before.clone();
      const res = op(m, v) ?? m;
      a.mesh = res;
      res.changed();
      this.redraw();
      this.emit('modal');
      if (opts.report) this.status(opts.report(res), 4000);
    };
    const run = (v: number[]) => {
      if (!opts.heavy) return doRun(v);
      clearTimeout(pending);
      this.status(`${label}…`, 0);
      pending = window.setTimeout(() => { pending = 0; doRun(v); }, 30);
    };
    run(params.map((p) => p.value));
    this.modal = {
      kind: 'param', label, params, run, heavy: opts.heavy,
      flush: () => { if (pending) { clearTimeout(pending); pending = 0; doRun(params.map((p) => p.value)); } },
      onCancel: () => { clearTimeout(pending); pending = 0; a.mesh = before; this.history.cancelLast(); },
    };
    this.emit('modal');
  }

  setParam(i: number, value: number) {
    const m = this.modal;
    if (m?.kind !== 'param') return;
    const p = m.params[i];
    p.value = Math.min(p.max, Math.max(p.min, p.int ? Math.round(value) : value));
    m.run(m.params.map((x) => x.value));
  }

  /* ================================================================ gestures */
  private pickRadius(p: PInfo) { return p.type === 'touch' ? 30 : p.type === 'pen' ? 16 : 12; }

  private beginTool(x: number, y: number, p: PInfo): ToolHandler | null {
    // 1. active modal: drags drive it, a tap confirms
    if (this.modal) {
      const modal = this.modal;
      if (modal.kind === 'transform') {
        const s = modal.session;
        if (modal.flavor === 'key' && p.type === 'mouse') {
          // mouse-driven modal: click confirms, right click cancels
          return { move: () => {}, end: () => this.confirmModal(), cancel: () => {} };
        }
        s.beginDrag(x, y);
        let moved = false;
        return {
          move: (mx, my) => { moved = true; s.drag(mx, my); },
          end: () => { s.endDrag(); if (!moved) this.confirmModal(); else this.emit('modal'); },
          cancel: () => { s.endDrag(); },
        };
      }
      // param modal: horizontal drag adjusts first param
      const pm = modal;
      // the first continuous parameter (named choices are tapped, not dragged)
      const di = Math.max(0, pm.params.findIndex((q) => !q.choices));
      const p0 = pm.params[di];
      const start = p0.value;
      let moved = false;
      const setLive = (v: number) => {
        if (!pm.heavy) return this.setParam(di, v);
        // heavy ops: show the value while dragging, compute on release
        p0.value = Math.min(p0.max, Math.max(p0.min, p0.int ? Math.round(v) : v));
        this.emit('modal');
      };
      return {
        move: (mx) => { moved = true; setLive(start + (mx - x) * p0.drag); },
        end: () => { if (!moved) this.confirmModal(); else if (pm.heavy) pm.run(pm.params.map((q) => q.value)); },
        cancel: () => this.setParam(di, start),
      };
    }

    // 2. sculpt / weight paint / texture paint
    if (this.mode === 'sculpt') return this.beginSculpt(x, y, p);
    if (this.mode === 'weight') return this.beginWeightPaint(x, y, p);
    if (this.mode === 'paint') {
      const h = this.painter.begin3D(x, y, p);
      if (!h) return null;
      this.stroking = true;
      return {
        move: (mx, my, mp) => h.move(mx, my, mp),
        end: (ex, ey, ep) => { this.stroking = false; h.end(ex, ey, ep); this.vp.requestRender(); },
        cancel: () => { this.stroking = false; h.cancel(); this.vp.requestRender(); },
      };
    }

    // 2a. draw shape: drags / taps draw an outline on a plane
    if (this.mode === 'object' && this.shapeTool) return this.shapeHandler(x, y, p);

    // 2b. knife: any single-pointer drag draws a cut line
    if (this.isEditLike && this.tool === 'knife') return this.knifeHandler(x, y, p);

    // 3. gizmo
    if (this.settings.gizmo !== 'none') {
      const h = this.gizmo.hit(x, y, p.type === 'touch' ? 26 : 14);
      if (h) return this.gizmoDrag(h, x, y);
    }

    // 4. tweak (drag an element directly)
    if (this.isEditLike && this.tool === 'select' && this.settings.tweak) {
      const t = this.tweakHandler(x, y, p);
      if (t) return t;
    }
    if (this.mode === 'object' && p.type !== 'touch') {
      const hit = this.vp.pickObject(this.scene, x, y);
      if (hit && this.scene.selected.has(hit.obj.id)) return this.dragToMove(x, y, p, () => {});
    }
    // 5. pose: drag a bone to rotate it about its head
    if (this.mode === 'pose' && this.armObj) {
      const o = this.armObj, arm = o.armature!;
      const b = this.vp.pickBone(o, x, y, this.pickRadius(p));
      if (b >= 0) return this.dragToRotateBone(o, arm, b, x, y, p);
    }
    return null;
  }

  private dragToRotateBone(o: SceneObject, arm: rig.Armature, b: number, x: number, y: number, p: PInfo): ToolHandler {
    let s: TransformSession | null = null;
    const slop = p.type === 'touch' ? 10 : p.type === 'pen' ? 8 : 5;
    return {
      move: (mx, my) => {
        if (!s) {
          if (Math.hypot(mx - x, my - y) < slop) return;
          if (!arm.selected.includes(b)) { arm.selected = [b]; }
          arm.active = b;
          this.changed();
          s = this.startTransform('rotate', 'drag');
          s?.beginDrag(x, y);
        }
        s?.drag(mx, my);
      },
      end: (ex, ey, ep) => { if (s) this.confirmModal(); else this.tap(ex, ey, ep, 1); },
      cancel: () => { if (s) this.cancelModal(); },
    };
  }

  private beginWeightPaint(x: number, y: number, p: PInfo): ToolHandler | null {
    const a = this.active;
    if (!a || a.armature) return null;
    const g = this.ensureWeightGroup();
    if (!g) { this.status('Bind the mesh to an armature first (Object mode → Rig)'); return null; }
    this.record('Weight paint');
    this.stroking = true;
    const stroke = new WeightStroke(a, this.vp, this.wbrush, g, () => this.redraw(), (changed) => {
      this.stroking = false;
      if (!changed) this.history.cancelLast();
      this.changed();
    }, () => this.keyInvert);
    if (!stroke.begin(x, y, p) && p.type === 'touch') { this.stroking = false; this.history.cancelLast(); return null; }
    return stroke;
  }

  private gizmoDrag(h: GizmoHandle, x: number, y: number): ToolHandler {
    this.activeHandle = h;
    const s = this.startTransform(h.kind, 'drag', h.axis);
    if (!s) return { move() {}, end() {}, cancel() {} };
    s.beginDrag(x, y);
    return {
      move: (mx, my) => s.drag(mx, my),
      end: () => { this.confirmModal(); },
      cancel: () => this.cancelModal(),
    };
  }

  /** Pointer down on an element: tap selects, drag moves it. */
  private tweakHandler(x: number, y: number, p: PInfo): ToolHandler | null {
    const a = this.editObj!;
    const m = a.mesh;
    const r = this.pickRadius(p);
    let onSelected = false;
    let selectIt: (() => void) | null = null;
    if (this.selectMode === 'vert') {
      const v = this.pickVertex(x, y, r);
      if (v < 0) return null;
      onSelected = m.selV.has(v);
      selectIt = () => { if (!onSelected) { if (this.selOp !== 'add' && !p.shift) m.clearSelection(); m.selV.add(v); m.flush('vert'); } };
    } else if (this.selectMode === 'edge') {
      const k = this.pickEdge(x, y, r);
      if (!k || !m.selE.has(k)) return null;
      onSelected = true;
    } else {
      const f = this.pickFace(x, y);
      if (f < 0 || !m.selF.has(f)) return null;
      onSelected = true;
    }
    if (p.type === 'touch' && this.selectMode !== 'vert' && !onSelected) return null;
    return this.dragToMove(x, y, p, () => selectIt?.());
  }

  /** Generic: no-move = tap (select), move beyond slop = start a free move. */
  private dragToMove(x: number, y: number, p: PInfo, beforeMove: () => void): ToolHandler {
    let s: TransformSession | null = null;
    const slop = p.type === 'touch' ? 10 : p.type === 'pen' ? 8 : 5;
    return {
      move: (mx, my) => {
        if (!s) {
          if (Math.hypot(mx - x, my - y) < slop) return;
          beforeMove();
          this.changed();
          s = this.startTransform('move', 'drag');
          s?.beginDrag(x, y);
        }
        s?.drag(mx, my);
      },
      end: (ex, ey, ep) => {
        if (s) this.confirmModal();
        else this.tap(ex, ey, ep, 1);
      },
      cancel: () => { if (s) this.cancelModal(); },
    };
  }

  private beginSculpt(x: number, y: number, p: PInfo): ToolHandler | null {
    const a = this.active;
    if (!a) return null;
    this.record(`Sculpt ${this.brush.type}`);
    this.stroking = true;
    const stroke = new SculptStroke(a, this.vp, this.brush,
      () => { this.redraw(); },
      (changed) => {
        this.stroking = false;
        if (!changed) this.history.cancelLast();
        else if (stroke.limitHit) this.status('Dynamic topology paused: face limit reached');
        else if (stroke.added) this.status(`+${stroke.added} faces · ${a.mesh.faces.length} total`);
        this.changed();
      },
      () => { this.stroking = false; this.revertLast(); },
      () => this.keyInvert,
    );
    const hit = stroke.begin(x, y, p);
    if (!hit && p.type === 'touch') { this.stroking = false; this.history.cancelLast(); return null; }
    this.redraw();
    const self = this;
    return {
      move(mx, my, mp) { self.hover = { x: mx, y: my, type: mp.type }; stroke.move(mx, my, mp); },
      end(ex, ey, ep) { stroke.end(ex, ey, ep); },
      cancel() { stroke.cancel(); },
    };
  }

  private beginBox(x: number, y: number, p: PInfo): ToolHandler | null {
    if (this.mode === 'sculpt' || this.mode === 'paint' || this.modal) return null;
    if (this.isEditLike && this.tool === 'loopcut') return null;
    this.box = { x0: x, y0: y, x1: x, y1: y };
    const op: SelOp = p.shift ? 'add' : p.ctrl ? 'sub' : this.selOp;
    return {
      move: (mx, my) => { this.box!.x1 = mx; this.box!.y1 = my; this.vp.requestRender(); },
      end: () => { const b = this.box!; this.box = null; this.boxSelect(b, op); },
      cancel: () => { this.box = null; this.vp.requestRender(); },
    };
  }

  private tap(x: number, y: number, p: PInfo, count: number) {
    if (this.modal) { this.confirmModal(); return; }
    const op: SelOp = p.shift ? 'add' : p.ctrl ? 'sub' : this.selOp;
    if (this.mode === 'object') {
      const hit = this.vp.pickObject(this.scene, x, y);
      if (hit && count >= 2 && hit.obj.id === this.scene.activeId && op === 'set') { this.setMode('edit'); return; }
      this.selectObject(hit?.obj ?? null, op);
      return;
    }
    if (this.mode === 'sculpt' || this.mode === 'weight' || this.mode === 'paint') return;
    if (this.mode === 'pose') { this.selectBoneAt(x, y, p, op); return; }
    const a = this.editObj;
    if (!a) return;
    if (this.tool === 'loopcut') {
      const k = this.pickEdge(x, y, this.pickRadius(p) + 10);
      if (k) this.loopCutAt(k);
      return;
    }
    if (this.tool === 'knife') return;
    this.selectAt(x, y, p, op, count);
  }

  private onHover(x: number, y: number, p: PInfo | null) {
    this.hover = p && x >= 0 ? { x, y, type: p.type } : null;
    if (this.draft?.kind === 'poly' && !this.modal) {
      this.draft.cursor = this.hover ? this.toPlane(this.draft.plane, x, y) : null;
      this.vp.requestRender();
      return;
    }
    if (this.mode === 'paint') { this.painter.hover3D(this.hover ? x : -1, y); this.vp.requestRender(); return; }
    // gizmo hot state
    const prevHot = this.gizmo.hot;
    this.gizmo.hot = this.hover && !this.modal ? this.gizmo.hit(x, y, p?.type === 'pen' ? 14 : 12) : null;
    // mouse/key-driven modal
    if (this.modal?.kind === 'transform' && this.modal.flavor === 'key' && this.hover && p?.type !== 'touch') {
      this.modal.session.drag(x, y);
      return;
    }
    // preselection (pen / mouse hover)
    const a = this.editObj;
    const prevPre = JSON.stringify(this.preselect);
    this.preselect = null;
    this.loopPreview = null;
    if (a && this.hover && !this.modal && !this.gizmo.hot) {
      const r = this.pickRadius(p!);
      if (this.tool === 'loopcut') {
        const k = this.pickEdge(x, y, r + 10);
        if (k) this.loopPreview = this.loopPreviewFor(k);
      } else if (this.selectMode === 'vert') { const v = this.pickVertex(x, y, r); if (v >= 0) this.preselect = { kind: 'vert', id: v }; }
      else if (this.selectMode === 'edge') { const k = this.pickEdge(x, y, r); if (k) this.preselect = { kind: 'edge', id: k }; }
    }
    if (this.mode === 'sculpt' || this.tool === 'loopcut' || prevPre !== JSON.stringify(this.preselect) || prevHot !== this.gizmo.hot) this.vp.requestRender();
    else this.vp.requestRender();
  }

  /* ================================================================ picking */
  private projCache: { key: string; pts: Float32Array; vis: Uint8Array } | null = null;

  /** Screen positions + visibility of the edit object's vertices. */
  private projected(): { pts: Float32Array; vis: Uint8Array } | null {
    const a = this.editObj;
    if (!a) return null;
    const m = a.mesh;
    this.vp.cam.update();
    const camKey = this.vp.cam.camera.matrixWorld.elements.map((x) => x.toFixed(5)).join(',') + this.vp.cam.distance + this.vp.width + this.vp.height + this.vp.cam.ortho;
    const key = `${a.id}|${m.version}|${camKey}|${this.seeThrough}|${a.position}|${a.rotation}|${a.scale}`;
    if (this.projCache?.key === key) return this.projCache;
    const M = this.vp.objectMatrix(a);
    const n = m.verts.length;
    const pts = new Float32Array(n * 2);
    const vis = new Uint8Array(n);
    const w = new THREE.Vector3();
    for (let i = 0; i < n; i++) {
      w.set(...m.verts[i]).applyMatrix4(M);
      const s = this.vp.project(w);
      pts[i * 2] = s.x; pts[i * 2 + 1] = s.y;
      vis[i] = s.behind ? 0 : this.seeThrough ? 1 : this.vp.isVisible(w) ? 1 : 0;
    }
    this.projCache = { key, pts, vis };
    return this.projCache;
  }

  pickVertex(x: number, y: number, r: number): number {
    const P = this.projected();
    if (!P) return -1;
    let best = -1, bd = r;
    for (let i = 0; i < P.vis.length; i++) {
      if (!P.vis[i]) continue;
      const d = Math.hypot(P.pts[i * 2] - x, P.pts[i * 2 + 1] - y);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  pickEdge(x: number, y: number, r: number): string | null {
    const P = this.projected();
    const a = this.editObj;
    if (!P || !a) return null;
    let best: string | null = null, bd = r;
    const M = this.vp.objectMatrix(a);
    for (const e of a.mesh.edges) {
      const ax = P.pts[e.a * 2], ay = P.pts[e.a * 2 + 1], bx = P.pts[e.b * 2], by = P.pts[e.b * 2 + 1];
      const d = segDist(x, y, ax, ay, bx, by);
      if (d >= bd) continue;
      if (!this.seeThrough && !P.vis[e.a] && !P.vis[e.b]) {
        // check midpoint visibility for long edges whose ends are hidden
        const mid = v3(a.mesh.verts[e.a]).add(v3(a.mesh.verts[e.b])).multiplyScalar(0.5).applyMatrix4(M);
        if (!this.vp.isVisible(mid)) continue;
      }
      bd = d; best = e.key;
    }
    return best;
  }

  pickFace(x: number, y: number): number {
    const a = this.editObj;
    if (!a) return -1;
    if (this.vp.settings.xray) {
      // nearest face centre in screen space, preferring the face under the cursor
      const P = this.projected()!;
      let best = -1, bd = 40;
      a.mesh.faces.forEach((f, fi) => {
        let cx = 0, cy = 0;
        for (const v of f.v) { cx += P.pts[v * 2]; cy += P.pts[v * 2 + 1]; }
        cx /= f.v.length; cy /= f.v.length;
        const inside = pointInPoly(x, y, f.v.map((v) => [P.pts[v * 2], P.pts[v * 2 + 1]]));
        const d = Math.hypot(cx - x, cy - y) * (inside ? 0.25 : 1);
        if (d < bd) { bd = d; best = fi; }
      });
      return best;
    }
    const hit = this.vp.pickCageFace(a, x, y);
    return hit ? hit.face : -1;
  }

  private selectAt(x: number, y: number, p: PInfo, op: SelOp, count: number) {
    const a = this.editObj!;
    const m = a.mesh;
    const r = this.pickRadius(p);
    // set: replace · add: toggle (so a misplaced tap can be undone by tapping again) · sub: remove
    const apply = <T>(set: Set<T>, id: T) => {
      if (op === 'set') { m.clearSelection(); set.add(id); }
      else if (op === 'add') { if (set.has(id)) set.delete(id); else set.add(id); }
      else set.delete(id);
    };
    if (this.selectMode === 'vert') {
      const v = this.pickVertex(x, y, r);
      if (v < 0) { if (op === 'set') m.clearSelection(); }
      else {
        if (count >= 2) { m.selV.add(v); ops.selectLinked(m, 'vert'); }
        else apply(m.selV, v);
      }
      m.flush('vert');
    } else if (this.selectMode === 'edge') {
      const k = this.pickEdge(x, y, r);
      if (!k) { if (op === 'set') m.clearSelection(); }
      else if (count >= 2 || p.alt) {
        const loop = ops.edgeLoop(m, k);
        if (op === 'set') m.clearSelection();
        for (const e of loop) { if (op === 'sub') m.selE.delete(e); else m.selE.add(e); }
      } else apply(m.selE, k);
      m.flush('edge');
    } else {
      const f = this.pickFace(x, y);
      if (f < 0) { if (op === 'set') m.clearSelection(); }
      else if (count >= 2) {
        m.selF.add(f); m.flush('face'); ops.selectLinked(m, 'face');
        m.flush('vert');
      } else apply(m.selF, f);
      if (count < 2) m.flush('face');
    }
    this.changed();
  }

  private boxSelect(b: { x0: number; y0: number; x1: number; y1: number }, op: SelOp) {
    const x0 = Math.min(b.x0, b.x1), x1 = Math.max(b.x0, b.x1), y0 = Math.min(b.y0, b.y1), y1 = Math.max(b.y0, b.y1);
    const inside = (x: number, y: number) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
    if (Math.abs(x1 - x0) < 3 && Math.abs(y1 - y0) < 3) { this.vp.requestRender(); return; }
    if (this.mode === 'object') {
      if (op === 'set') this.scene.selected.clear();
      for (const o of this.scene.objects) {
        if (!o.visible) continue;
        const M = this.vp.objectMatrix(o);
        const box = new THREE.Box3();
        for (const p of o.mesh.verts) box.expandByPoint(v3(p).applyMatrix4(M));
        const s = this.vp.project(box.getCenter(new THREE.Vector3()));
        if (inside(s.x, s.y)) { if (op === 'sub') this.scene.selected.delete(o.id); else this.scene.selected.add(o.id); }
      }
      if (!this.scene.selected.has(this.scene.activeId ?? '')) this.scene.activeId = [...this.scene.selected][0] ?? this.scene.activeId;
      this.changed();
      return;
    }
    if (this.mode === 'pose') {
      const o = this.armObj;
      if (!o) return;
      const arm = o.armature!;
      const sel = new Set(op === 'set' ? [] : arm.selected);
      this.vp.boneEndsWorld(o).forEach(([h, t], i) => {
        const s = this.vp.project(h.clone().lerp(t, 0.5));
        if (!inside(s.x, s.y)) return;
        if (op === 'sub') sel.delete(i); else sel.add(i);
      });
      arm.selected = [...sel];
      if (!sel.has(arm.active)) arm.active = arm.selected[0] ?? -1;
      this.changed();
      return;
    }
    const a = this.editObj;
    if (!a) return;
    const m = a.mesh;
    const P = this.projected()!;
    if (op === 'set') m.clearSelection();
    if (this.selectMode === 'vert') {
      for (let i = 0; i < P.vis.length; i++) if (P.vis[i] && inside(P.pts[i * 2], P.pts[i * 2 + 1])) { if (op === 'sub') m.selV.delete(i); else m.selV.add(i); }
      m.flush('vert');
    } else if (this.selectMode === 'edge') {
      for (const e of m.edges) {
        if (!P.vis[e.a] || !P.vis[e.b]) continue;
        if (inside(P.pts[e.a * 2], P.pts[e.a * 2 + 1]) && inside(P.pts[e.b * 2], P.pts[e.b * 2 + 1])) { if (op === 'sub') m.selE.delete(e.key); else m.selE.add(e.key); }
      }
      m.flush('edge');
    } else {
      const M = this.vp.objectMatrix(a);
      m.faces.forEach((f, fi) => {
        const c = v3(m.faceCenter(fi)).applyMatrix4(M);
        const s = this.vp.project(c);
        if (!inside(s.x, s.y)) return;
        if (!this.seeThrough && !this.vp.isVisible(c) && !f.v.some((v) => P.vis[v])) return;
        if (op === 'sub') m.selF.delete(fi); else m.selF.add(fi);
      });
      m.flush('face');
    }
    this.changed();
  }

  selectObject(o: SceneObject | null, op: SelOp = 'set') {
    if (!o) { if (op === 'set') this.scene.selected.clear(); }
    else if (op === 'set') { this.scene.selected = new Set([o.id]); this.scene.activeId = o.id; }
    else if (op === 'add') {
      if (this.scene.selected.has(o.id) && this.scene.activeId === o.id) this.scene.selected.delete(o.id);
      else { this.scene.selected.add(o.id); this.scene.activeId = o.id; }
    } else this.scene.selected.delete(o.id);
    this.changed();
  }

  /* ================================================================ overlay */
  private drawOverlay() {
    this.afterOverlay();
    const ctx = this.overlay;
    const dpr = this.vp.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // gizmo
    const showGizmo = this.settings.gizmo !== 'none' && !(this.mode === 'object' && this.shapeTool) && (this.mode === 'object' || this.isEditLike || this.mode === 'pose') && (!this.modal || (this.modal.kind === 'transform' && this.modal.flavor === 'drag'));
    const pivot = showGizmo ? (this.modal?.kind === 'transform' ? this.modal.session.pivot.clone().applyMatrix4(this.modal.session.matrix()) : this.selectionPivot()) : null;
    this.gizmo.update(this.vp, pivot, this.settings.gizmo);
    this.gizmo.draw(ctx, this.activeHandle);
    // modal pivot guide
    if (this.modal?.kind === 'transform' && this.modal.flavor !== 'drag') {
      const s = this.modal.session;
      const pc = this.vp.project(s.pivot.clone().applyMatrix4(s.matrix()));
      ctx.fillStyle = '#ffd27a';
      ctx.beginPath(); ctx.arc(pc.x, pc.y, 4, 0, Math.PI * 2); ctx.fill();
      const av = s.axisVector();
      if (av) {
        const a = this.vp.project(s.pivot.clone().addScaledVector(av, -1000)), b = this.vp.project(s.pivot.clone().addScaledVector(av, 1000));
        const p0 = this.vp.project(s.pivot);
        ctx.strokeStyle = s.axis === 'x' ? '#ee4b55' : s.axis === 'y' ? '#7ccf3a' : s.axis === 'z' ? '#4a86f0' : '#ffd27a';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        // draw a long line through the pivot along the axis direction (clip-safe)
        const dx = b.x - a.x, dy = b.y - a.y, l = Math.hypot(dx, dy) || 1;
        ctx.moveTo(p0.x - (dx / l) * 4000, p0.y - (dy / l) * 4000);
        ctx.lineTo(p0.x + (dx / l) * 4000, p0.y + (dy / l) * 4000);
        ctx.stroke();
      }
    }
    // box select
    if (this.box) {
      const b = this.box;
      ctx.strokeStyle = '#ffffff';
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.min(b.x0, b.x1) + 0.5, Math.min(b.y0, b.y1) + 0.5, Math.abs(b.x1 - b.x0), Math.abs(b.y1 - b.y0));
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(255,255,255,0.06)';
      ctx.fillRect(Math.min(b.x0, b.x1), Math.min(b.y0, b.y1), Math.abs(b.x1 - b.x0), Math.abs(b.y1 - b.y0));
    }
    // preselection
    const a = this.editObj;
    if (a && this.preselect) {
      const M = this.vp.objectMatrix(a);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      if (this.preselect.kind === 'vert') {
        const s = this.vp.project(v3(a.mesh.verts[this.preselect.id as number]).applyMatrix4(M));
        ctx.beginPath(); ctx.arc(s.x, s.y, 7, 0, Math.PI * 2); ctx.stroke();
      } else if (this.preselect.kind === 'edge') {
        const [i, j] = parseKey(this.preselect.id as string);
        if (a.mesh.verts[i] && a.mesh.verts[j]) {
          const s1 = this.vp.project(v3(a.mesh.verts[i]).applyMatrix4(M)), s2 = this.vp.project(v3(a.mesh.verts[j]).applyMatrix4(M));
          ctx.beginPath(); ctx.moveTo(s1.x, s1.y); ctx.lineTo(s2.x, s2.y); ctx.stroke();
        }
      }
    }
    // knife line
    if (this.knifeLine) {
      const k = this.knifeLine;
      ctx.strokeStyle = '#ffe14d';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(k.x0, k.y0); ctx.lineTo(k.x1, k.y1); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#ffe14d';
      for (const h of k.hits) ctx.fillRect(h.x - 3.5, h.y - 3.5, 7, 7);
    }
    if (this.sketch && this.mode === 'object' && this.shapeTool) this.drawSketch(ctx);
    if (this.draft) this.drawDraft(ctx);
    // proportional editing radius
    if (this.modal?.kind === 'transform' && this.modal.session.target.kind === 'verts' && this.modal.session.target.prop) {
      const s = this.modal.session;
      const c = s.pivot.clone().applyMatrix4(s.matrix());
      const pc = this.vp.project(c);
      const right = new THREE.Vector3().setFromMatrixColumn(this.vp.cam.camera.matrixWorld, 0);
      const pe = this.vp.project(c.clone().addScaledVector(right, this.settings.proportional.radius));
      const r = Math.hypot(pe.x - pc.x, pe.y - pc.y);
      ctx.strokeStyle = 'rgba(255,255,255,0.7)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.arc(pc.x, pc.y, r, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
    }
    // loop cut preview
    if (a && this.loopPreview) {
      const M = this.vp.objectMatrix(a);
      ctx.strokeStyle = '#ffe14d';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (const [p, q] of this.loopPreview) {
        const s1 = this.vp.project(v3(p).applyMatrix4(M)), s2 = this.vp.project(v3(q).applyMatrix4(M));
        ctx.moveTo(s1.x, s1.y); ctx.lineTo(s2.x, s2.y);
      }
      ctx.stroke();
    }
    // weight brush cursor
    if (this.mode === 'weight' && this.hover) {
      const r = this.wbrush.radius;
      ctx.strokeStyle = this.keyInvert ? '#6fb6ff' : '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(this.hover.x, this.hover.y, r, 0, Math.PI * 2); ctx.stroke();
    }
    // sculpt brush cursor
    if (this.mode === 'paint' && this.painter.cursor3d && (this.hover || this.stroking)) {
      const c = this.painter.cursor3d;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(c.x, c.y, Math.max(2, c.r), 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = 'rgba(0,0,0,0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(c.x, c.y, Math.max(2, c.r) + 1.5, 0, Math.PI * 2); ctx.stroke();
    }
    if (this.mode === 'sculpt' && this.hover) {
      let r = this.brush.radius;
      ctx.strokeStyle = this.brush.invert !== this.keyInvert ? '#6fb6ff' : '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(this.hover.x, this.hover.y, r, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 0.5;
      r *= 0.5;
      ctx.beginPath(); ctx.arc(this.hover.x, this.hover.y, r * this.brush.strength, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
    }
  }

  private loopPreviewFor(k: string): [V3, V3][] {
    const a = this.editObj!;
    const ring = ops.edgeRing(a.mesh, k);
    const res: [V3, V3][] = [];
    const mid = (e: [number, number]) => { const p = a.mesh.verts[e[0]], q = a.mesh.verts[e[1]]; return [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2] as V3; };
    for (let i = 0; i + 1 < ring.edges.length; i++) res.push([mid(ring.edges[i]), mid(ring.edges[i + 1])]);
    if (ring.closed && ring.edges.length > 2) res.push([mid(ring.edges[ring.edges.length - 1]), mid(ring.edges[0])]);
    if (ring.edges.length === 1) {
      // single edge with no quad ring: show the edge itself
      const e = ring.edges[0];
      res.push([a.mesh.verts[e[0]], a.mesh.verts[e[1]]]);
    }
    return res;
  }


  /* ================================================================ draw shape */
  setShapeTool(on: boolean) {
    this.confirmModal();
    if (on && this.mode !== 'object') this.setMode('object');
    if (on && this.mode !== 'object') return;
    this.shapeTool = on;
    this.draft = null;
    this.emit('mode');
    this.redraw();
    if (on) this.status(this.shapeHint(), 5000);
  }
  setShapeKind(k: ShapeKind) {
    this.confirmModal();
    this.shapeOpts.kind = k;
    this.draft = null;
    this.emit('mode');
    this.redraw();
    this.status(this.shapeHint(), 4000);
  }
  setShapePlane(pl: ShapePlane) {
    this.confirmModal();
    this.shapeOpts.plane = pl;
    this.draft = null;
    this.emit('mode');
    this.redraw();
    if (this.sketch) { this.status('The current sketch keeps its plane: extrude or clear it to sketch on the new one', 4000); return; }
    this.status(pl === 'ground' ? 'Draw on the ground (Y = 0)' : pl === 'view' ? 'Draw facing the camera, through the view centre' : 'Draw on the face you start on: then cut into it or add to it', 4000);
  }
  shapeHint() {
    const k = this.shapeOpts.kind;
    return k === 'pencil' ? (this.pencil.erase ? 'Eraser: rub out parts of the sketch' : 'Sketch with one finger or a pen: lines become strips, closed loops fill · ✓ extrudes the sketch') : k === 'poly' ? 'Tap the corners; tap the first one (or ✓) to close' : k === 'rect' ? 'Drag from corner to corner' : 'Drag from the centre outwards';
  }

  /** Drawing plane under a screen point for the current plane setting. */
  private makePlane(x: number, y: number): DrawPlane {
    const cam = this.vp.cam.camera;
    cam.updateMatrixWorld();
    const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).normalize();
    const back = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 2).normalize();
    const frame = (o: THREE.Vector3, n: THREE.Vector3, host: SceneObject | null): DrawPlane => {
      let u = right.clone().addScaledVector(n, -right.dot(n));
      if (u.lengthSq() < 1e-6) u = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1).addScaledVector(n, -n.dot(new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1)));
      u.normalize();
      // axis-aligned plane: line u up with a world axis too, so grid snapping matches the grid
      if (Math.max(Math.abs(n.x), Math.abs(n.y), Math.abs(n.z)) > 0.999) u = snapAxis(u, 0.6) ?? u;
      const v = n.clone().cross(u).normalize();
      return { o, u, v, n, host };
    };
    const pl = this.shapeOpts.plane;
    if (pl === 'surface') {
      const hit = this.vp.pickObject(this.scene, x, y);
      if (hit?.normal && !hit.obj.armature && hit.obj.mesh.faces.length) {
        const n = hit.normal.clone();
        if (n.dot(back) < 0 && hit.obj.display === 'wire') n.negate();
        return frame(hit.point.clone(), n, hit.obj);
      }
    }
    const dir = this.vp.ray(x, y).ray.direction;
    if (pl !== 'view' && Math.abs(dir.y) > 0.12 && Math.abs(back.y) > 0.12) return frame(new THREE.Vector3(), new THREE.Vector3(0, 1, 0), null);
    // view plane through the orbit centre; snaps to the world axes in front / side / top views
    const n = snapAxis(back, 0.978) ?? back.clone();
    return frame(this.vp.cam.target.clone(), n, null);
  }

  /** Screen point → plane coordinates (snapped to the grid step when snapping is on). */
  private toPlane(pl: DrawPlane, x: number, y: number, snap = true): V2 | null {
    const hit = this.vp.ray(x, y).ray.intersectPlane(new THREE.Plane().setFromNormalAndCoplanarPoint(pl.n, pl.o), new THREE.Vector3());
    if (!hit) return null;
    const d = hit.sub(pl.o);
    let a = d.dot(pl.u), b = d.dot(pl.v);
    if (snap && this.settings.snap.enabled) { const s = this.settings.snap.move; a = Math.round(a / s) * s; b = Math.round(b / s) * s; }
    return [a, b];
  }
  private planeWorld(pl: DrawPlane, p: V2) { return pl.o.clone().addScaledVector(pl.u, p[0]).addScaledVector(pl.v, p[1]); }
  private planeScreen(pl: DrawPlane, p: V2) { return this.vp.project(this.planeWorld(pl, p)); }
  /** Screen pixels per plane unit near a plane point. */
  private planePx(pl: DrawPlane, p: V2) {
    const a = this.planeScreen(pl, p), b = this.planeScreen(pl, [p[0] + 1, p[1]]), c = this.planeScreen(pl, [p[0], p[1] + 1]);
    return Math.max(1e-6, Math.hypot(b.x - a.x, b.y - a.y), Math.hypot(c.x - a.x, c.y - a.y));
  }

  private shapeHandler(x: number, y: number, p: PInfo): ToolHandler {
    const none: ToolHandler = { move() {}, end() {}, cancel() {} };
    const kind = this.shapeOpts.kind;
    if (this.draft && this.draft.kind !== kind) this.draft = null;
    if (kind === 'pencil') return this.strokeHandler(x, y, p);
    if (kind === 'poly') {
      const d = this.draft ?? { plane: this.makePlane(x, y), kind, pts: [], cursor: null };
      const q0 = this.toPlane(d.plane, x, y);
      if (!q0) return none;
      this.draft = d;
      d.cursor = q0;
      this.vp.requestRender();
      const r = this.pickRadius(p) + 4;
      const near = (q: V2, i: number) => { if (!d.pts[i]) return false; const s = this.planeScreen(d.plane, d.pts[i]), c = this.planeScreen(d.plane, q); return Math.hypot(s.x - c.x, s.y - c.y) <= r; };
      return {
        move: (mx, my) => { const q = this.toPlane(d.plane, mx, my); if (q) { d.cursor = q; this.vp.requestRender(); } },
        end: () => {
          const q = d.cursor;
          d.cursor = p.type === 'touch' ? null : q;
          if (!q) return;
          if (d.pts.length >= 3 && (near(q, 0) || near(q, d.pts.length - 1))) { this.closeDraft(); return; }
          if (d.pts.length && near(q, d.pts.length - 1)) { this.vp.requestRender(); return; }
          d.pts.push(q);
          this.emit('shape');
          this.vp.requestRender();
          if (d.pts.length === 1) this.status('Tap the next corner · tap the first corner or ✓ to close', 4000);
        },
        // a second finger (navigation) keeps the corners placed so far
        cancel: () => { d.cursor = null; this.vp.requestRender(); },
      };
    }
    const plane = this.makePlane(x, y);
    const q0 = this.toPlane(plane, x, y);
    if (!q0) { this.status('Can’t draw there: turn the view or pick another plane', 3000); return none; }
    const d: ShapeDraft = { plane, kind, pts: [q0, q0], cursor: null };
    this.draft = d;
    return {
      move: (mx, my) => {
        const q = this.toPlane(plane, mx, my);
        if (q) d.pts[1] = q;
        this.vp.requestRender();
      },
      end: () => {
        const a = this.planeScreen(plane, d.pts[0]), b = this.planeScreen(plane, d.pts[1]);
        if (Math.hypot(a.x - b.x, a.y - b.y) < 6) { this.draft = null; this.vp.requestRender(); this.status(this.shapeHint(), 3000); return; }
        this.closeDraft();
      },
      cancel: () => { this.draft = null; this.vp.requestRender(); },
    };
  }

  undoDraftPoint() {
    const d = this.draft;
    if (!d) return;
    if (d.kind === 'poly' && d.pts.length > 1) d.pts.pop(); else this.draft = null;
    this.emit('shape');
    this.vp.requestRender();
  }
  cancelDraft() { if (!this.draft) return; this.draft = null; this.emit('shape'); this.vp.requestRender(); }

  /** Close the outline being drawn and start extruding it. */
  closeDraft() {
    const d = this.draft;
    if (!d) return;
    this.draft = null;
    this.emit('shape');
    this.vp.requestRender();
    const pl = d.plane;
    let pts = d.pts;
    if (d.kind === 'poly') pts = dedupe(pts, 1e-6);
    if (d.kind === 'poly' && pts.length < 3) { this.status('A shape needs at least three corners', 3000); return; }
    const outlineFor = (detail: number): V2[] => {
      if (d.kind === 'rect') return rectOutline(pts[0], pts[1], detail);
      if (d.kind === 'circle') return circleOutline(pts[0], Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]), detail);
      return chaikin(pts, detail);
    };
    const base = outlineFor(d.kind === 'circle' ? 32 : 0);
    let lo: V2 = [Infinity, Infinity], hi: V2 = [-Infinity, -Infinity];
    for (const q of base) { lo = [Math.min(lo[0], q[0]), Math.min(lo[1], q[1])]; hi = [Math.max(hi[0], q[0]), Math.max(hi[1], q[1])]; }
    const size = Math.max(hi[0] - lo[0], hi[1] - lo[1]);
    if (!(size > 1e-6) || Math.abs(signedArea2(base)) < size * size * 1e-4) { this.status('That shape has no area', 3000); return; }
    const c: V2 = d.kind === 'circle' ? pts[0] : [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2];
    const crosses = d.kind === 'poly' && selfIntersects(pts);
    const extra: ParamDef[] = [{ name: 'Taper', value: 1, min: 0, max: 3, step: 0.05, drag: 0.005 }];
    if (d.kind === 'poly') extra.push({ name: 'Smooth', value: 0, min: 0, max: 4, step: 1, drag: 0.02, int: true });
    else if (d.kind === 'rect') extra.push({ name: 'Round', value: 0, min: 0, max: 1, step: 0.05, drag: 0.004 });
    else extra.push({ name: 'Segments', value: 32, min: 3, max: 128, step: 1, drag: 0.15, int: true });
    this.startExtrude(pl, SHAPE_LABEL[d.kind], c, size, size * 0.4, extra, (v, o) => {
      const outline = outlineFor(v[2]).map((q) => [q[0] - c[0], q[1] - c[1]] as V2);
      return extrudeOutline(outline, { depth: o.depth, taper: v[1], centered: o.centered, offset: o.offset });
    }, { warn: crosses ? 'The outline crosses itself, so the caps may look wrong' : '' });
  }

  /**
   * Add an object on the drawing plane and start the extrude modal. `extra`
   * params sit between Depth and Both sides; `build` gets every value (Depth at
   * 0, the extras from 1) plus the signed depth / offset to use.
   */
  private startExtrude(pl: DrawPlane, name: string, c: V2, size: number, depthGuess: number, extra: ParamDef[],
    build: (v: number[], o: { depth: number; offset: number; centered: boolean }) => Mesh,
    opts: { warn?: string; onCancel?: () => void } = {}) {
    this.record('Draw shape');
    const host = pl.host && this.scene.objects.includes(pl.host) ? pl.host : null;
    const o = new SceneObject(this.scene.uniqueName(name), new Mesh());
    const w = this.planeWorld(pl, c);
    o.position = [w.x, w.y, w.z];
    const e = new THREE.Euler().setFromRotationMatrix(new THREE.Matrix4().makeBasis(pl.u, pl.n, pl.v.clone().negate()), 'XYZ');
    o.rotation = [e.x, e.y, e.z];
    if (host) o.material = { ...host.material };
    this.scene.add(o);

    const step = niceStep(size / 20);
    const depth0 = Math.max(step, Math.round(depthGuess / step) * step);
    const params: ParamDef[] = [{ name: 'Depth', value: depth0, min: -1000, max: 1000, step, drag: Math.max(0.0005, size / 250) }, ...extra];
    const bothIdx = params.length;
    params.push({ name: 'Both sides', value: 0, min: 0, max: 1, step: 1, drag: 0, int: true, choices: ['off', 'on'] });
    const resIdx = host ? params.length : -1;
    if (host) params.push({ name: 'Result', value: 0, min: 0, max: 2, step: 1, drag: 0, int: true, choices: ['new object', 'union', 'cut'] });

    const eps = Math.max(1e-4, size * 1e-3);
    const run = (v: number[]) => {
      const res = resIdx >= 0 ? v[resIdx] : 0;
      const centered = v[bothIdx] === 1;
      // cut goes into the surface, union grows out of it; both overlap the surface a little so the boolean is clean
      const depth = res === 2 ? -Math.abs(v[0]) : res === 1 ? Math.abs(v[0]) : v[0];
      const offset = centered ? 0 : res === 2 ? eps : res === 1 ? -eps : 0;
      o.mesh = build(v, { depth, offset, centered });
      o.display = res ? 'wire' : 'solid';
      this.redraw();
      this.emit('modal');
    };
    run(params.map((q) => q.value));
    this.modal = {
      kind: 'param', label: `Extrude ${name.toLowerCase()}`, params, run,
      flush: () => {
        const res = resIdx >= 0 ? params[resIdx].value : 0;
        if (!host || !res) { this.status(`${o.name}: ${o.mesh.faces.length} faces`); return; }
        if (!o.mesh.faces.length || Math.abs(params[0].value) < 1e-9) { this.status('Give the shape some depth to combine it'); return; }
        const op: BoolOp = res === 2 ? 'difference' : 'union';
        const t0 = performance.now();
        host.mesh = csgBoolean(host.mesh, o.mesh, op, { matrix: objMatrix(host).invert().multiply(objMatrix(o)) });
        host.mesh.changed();
        this.scene.remove(o.id);
        this.scene.selected = new Set([host.id]);
        this.scene.activeId = host.id;
        this.status(`${BOOL_LABEL[op]} into ${host.name}: ${host.mesh.faces.length} faces · ${Math.round(performance.now() - t0)} ms`, 3500);
      },
      onCancel: () => { this.revertLast(); opts.onCancel?.(); },
    };
    this.emit('modal');
    this.status(`${opts.warn ? opts.warn + ' · ' : ''}Drag in the view to set the depth · tap or ✓ to finish`, 5000);
  }

  /* ---------------------------------------------------------------- pencil sketch */
  private strokeHandler(x: number, y: number, p: PInfo): ToolHandler {
    const none: ToolHandler = { move() {}, end() {}, cancel() {} };
    const fresh = !this.sketch;
    const sk = this.sketch ?? { plane: this.makePlane(x, y), strokes: [] };
    const pl = sk.plane;
    const q0 = this.toPlane(pl, x, y, false);
    if (!q0) { if (!fresh) this.status('That point is off the sketch plane: turn the view back', 2500); else this.status('Can’t draw there: turn the view or pick another plane', 3000); return none; }
    this.sketch = sk;
    const er = this.pencil.erase;
    const px = Math.max(1, er ? Math.max(this.pencil.width * 2, 24) : this.pencil.width);
    const unit = 1 / this.planePx(pl, q0);
    const rad = (pi: PInfo) => {
      const pr = pi.type === 'pen' && this.pencil.pressure && !er && pi.pressure > 0 ? 0.15 + 0.85 * pi.pressure : 1;
      return (px / 2) * unit * pr;
    };
    const st: SketchStroke = { pts: [q0], r: [rad(p)], closed: false, erase: er };
    sk.strokes.push(st);
    this.vp.requestRender();
    let last = { x, y };
    let travel = 0;
    const drop = () => {
      const i = sk.strokes.indexOf(st);
      if (i >= 0) sk.strokes.splice(i, 1);
      if (!sk.strokes.length) this.sketch = null;
    };
    return {
      move: (mx, my, mp) => {
        const dpx = Math.hypot(mx - last.x, my - last.y);
        if (dpx < 2) return;
        const raw = this.toPlane(pl, mx, my, false);
        if (!raw) return;
        // light stabiliser: follow the finger with a little lag to smooth jitter
        const prev = st.pts[st.pts.length - 1];
        const k = st.pts.length < 3 ? 1 : 0.7;
        st.pts.push([prev[0] + (raw[0] - prev[0]) * k, prev[1] + (raw[1] - prev[1]) * k]);
        st.r.push(rad(mp));
        travel += dpx;
        last = { x: mx, y: my };
        this.vp.requestRender();
      },
      end: (ex, ey) => {
        const q = this.toPlane(pl, ex, ey, false);
        if (q && st.pts.length > 1) { st.pts.push(q); st.r.push(st.r[st.r.length - 1]); }
        if (!er && st.pts.length >= 8) {
          // an end that comes back near the start closes the loop: it gets filled
          const a = this.planeScreen(pl, st.pts[0]), b = this.planeScreen(pl, st.pts[st.pts.length - 1]);
          const gap = Math.max(22, px * 2);
          if (Math.hypot(a.x - b.x, a.y - b.y) < gap && travel > gap * 4) st.closed = true;
        }
        this.emit('shape');
        this.vp.requestRender();
        if (fresh) this.status('Keep sketching · lines become strips, closed loops fill · ✓ extrudes the sketch', 4000);
      },
      cancel: () => { drop(); this.emit('shape'); this.vp.requestRender(); },
    };
  }

  setPencil(opts: Partial<App['pencil']>) {
    Object.assign(this.pencil, opts);
    this.emit('shape');
    if (opts.erase !== undefined) this.status(this.shapeHint(), 3000);
  }
  undoStroke() {
    const sk = this.sketch;
    if (!sk) return;
    sk.strokes.pop();
    if (!sk.strokes.some((s) => !s.erase)) this.sketch = null;
    this.emit('shape');
    this.vp.requestRender();
  }
  clearSketch() { if (!this.sketch) return; this.sketch = null; this.emit('shape'); this.vp.requestRender(); this.status('Sketch cleared'); }

  /** Turn the pencil sketch into a solid (strokes become strips, closed loops fill). */
  extrudeSketch() {
    const sk = this.sketch;
    if (!sk) { this.status('Sketch something first'); return; }
    this.confirmModal();
    const strokes = sk.strokes;
    const t0 = performance.now();
    const cache = new Map<string, Region[]>();
    const regionsFor = (ws: number, smooth: number) => {
      const k = `${ws}|${smooth}`;
      let r = cache.get(k);
      if (!r) { r = sketchRegions(strokes, { widthScale: ws, smooth }); cache.set(k, r); if (cache.size > 12) cache.delete(cache.keys().next().value!); }
      return r;
    };
    const first = regionsFor(1, 1);
    if (!first.length) { this.status('Nothing to extrude: the sketch is empty or fully erased', 3000); return; }
    const b = strokeBounds(strokes)!;
    const c: V2 = [(b.lo[0] + b.hi[0]) / 2, (b.lo[1] + b.hi[1]) / 2];
    const size = Math.max(b.hi[0] - b.lo[0], b.hi[1] - b.lo[1]);
    let maxR = 0;
    for (const s of strokes) if (!s.erase) for (const r of s.r) maxR = Math.max(maxR, r);
    this.sketch = null;
    this.emit('shape');
    const extra: ParamDef[] = [
      { name: 'Thickness', value: 1, min: 0.1, max: 8, step: 0.1, drag: 0.01 },
      { name: 'Smooth', value: 1, min: 0, max: 4, step: 1, drag: 0.02, int: true },
    ];
    // strips read best about as tall as they are wide; filled shapes a bit taller
    const guess = strokes.some((s) => s.closed && !s.erase) ? size * 0.2 : Math.max(maxR * 4, size * 0.08);
    this.startExtrude(sk.plane, 'Sketch', c, size, guess, extra, (v, o) => {
      const regs = regionsFor(Math.round(v[1] * 100) / 100, v[2]).map((r) => ({
        outer: r.outer.map((q) => [q[0] - c[0], q[1] - c[1]] as V2),
        holes: r.holes.map((hl) => hl.map((q) => [q[0] - c[0], q[1] - c[1]] as V2)),
      }));
      return extrudeRegions(regs, { depth: o.depth, centered: o.centered, offset: o.offset });
    }, {
      warn: `${first.length} piece${first.length > 1 ? 's' : ''} · ${Math.round(performance.now() - t0)} ms`,
      // cancelling brings the sketch back
      onCancel: () => { this.sketch = sk; this.emit('shape'); this.vp.requestRender(); },
    });
  }

  private drawSketch(ctx: CanvasRenderingContext2D) {
    const sk = this.sketch!;
    const pl = sk.plane;
    const W = this.overlayCanvas.width, H = this.overlayCanvas.height;
    const cv = this.sketchCanvas ?? (this.sketchCanvas = document.createElement('canvas'));
    if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
    const c = cv.getContext('2d')!;
    const dpr = this.vp.dpr;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, W, H);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.lineCap = 'round';
    c.lineJoin = 'round';
    for (const s of sk.strokes) {
      c.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
      c.strokeStyle = c.fillStyle = s.erase ? '#000' : '#ffe14d';
      const sp = s.pts.map((q) => this.planeScreen(pl, q));
      if (sp.some((q) => q.behind)) continue;
      const k = this.planePx(pl, s.pts[0]);
      if (s.closed && sp.length > 2) {
        c.beginPath();
        sp.forEach((q, i) => (i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y)));
        c.closePath();
        c.fill();
      }
      if (sp.length === 1) { c.beginPath(); c.arc(sp[0].x, sp[0].y, Math.max(0.5, s.r[0] * k), 0, Math.PI * 2); c.fill(); continue; }
      const uniform = s.r.every((r) => Math.abs(r - s.r[0]) < s.r[0] * 0.02);
      if (uniform) {
        c.lineWidth = Math.max(1, 2 * s.r[0] * k);
        c.beginPath();
        sp.forEach((q, i) => (i ? c.lineTo(q.x, q.y) : c.moveTo(q.x, q.y)));
        if (s.closed) c.closePath();
        c.stroke();
      } else {
        for (let i = 0; i + 1 < sp.length; i++) {
          c.lineWidth = Math.max(1, (s.r[i] + s.r[i + 1]) * k);
          c.beginPath(); c.moveTo(sp[i].x, sp[i].y); c.lineTo(sp[i + 1].x, sp[i + 1].y); c.stroke();
        }
      }
    }
    c.globalCompositeOperation = 'source-over';
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 0.92;
    ctx.drawImage(cv, 0, 0);
    ctx.restore();
  }

  private drawDraft(ctx: CanvasRenderingContext2D) {
    const d = this.draft!;
    const pl = d.plane;
    let pts: V2[];
    let closed = true;
    if (d.kind === 'rect') pts = rectOutline(d.pts[0], d.pts[1]);
    else if (d.kind === 'circle') pts = circleOutline(d.pts[0], Math.hypot(d.pts[1][0] - d.pts[0][0], d.pts[1][1] - d.pts[0][1]), 48);
    else { pts = d.cursor ? [...d.pts, d.cursor] : d.pts; closed = pts.length > 2; }
    if (!pts.length) return;
    const sp = pts.map((q) => this.planeScreen(pl, q));
    ctx.beginPath();
    sp.forEach((s, i) => (i ? ctx.lineTo(s.x, s.y) : ctx.moveTo(s.x, s.y)));
    if (closed && sp.length > 2) { ctx.fillStyle = 'rgba(255,225,77,0.14)'; ctx.fill(); }
    ctx.strokeStyle = '#ffe14d';
    ctx.lineWidth = 2;
    ctx.stroke();
    if (closed && sp.length > 2 && d.kind !== 'rect' && d.kind !== 'circle') {
      // the closing edge
      ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(sp[sp.length - 1].x, sp[sp.length - 1].y); ctx.lineTo(sp[0].x, sp[0].y); ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.fillStyle = '#ffe14d';
    if (d.kind === 'poly') {
      for (let i = 0; i < d.pts.length; i++) { const s = sp[i]; ctx.fillRect(s.x - 3.5, s.y - 3.5, 7, 7); }
      if (d.pts.length >= 3) { ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(sp[0].x, sp[0].y, 11, 0, Math.PI * 2); ctx.stroke(); }
    }
    // dimensions
    let label = '';
    const f = (n: number) => (Math.abs(n) >= 100 ? n.toFixed(0) : Math.abs(n) >= 10 ? n.toFixed(1) : n.toFixed(2));
    if (d.kind === 'rect') label = `${f(Math.abs(d.pts[1][0] - d.pts[0][0]))} × ${f(Math.abs(d.pts[1][1] - d.pts[0][1]))}`;
    else if (d.kind === 'circle') label = `r ${f(Math.hypot(d.pts[1][0] - d.pts[0][0], d.pts[1][1] - d.pts[0][1]))}`;
    else if (d.kind === 'poly' && d.cursor && d.pts.length) { const l = d.pts[d.pts.length - 1], len = Math.hypot(d.cursor[0] - l[0], d.cursor[1] - l[1]); if (len > 1e-6) label = f(len); }
    if (label) {
      const s = d.kind === 'circle' ? sp[0] : this.planeScreen(pl, d.kind === 'rect' ? d.pts[1] : d.cursor!);
      ctx.font = '12px ui-monospace, monospace';
      const w = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(0,0,0,0.7)';
      ctx.fillRect(s.x + 10, s.y + 8, w + 8, 17);
      ctx.fillStyle = '#ffe14d';
      ctx.fillText(label, s.x + 14, s.y + 21);
    }
  }

  /* ================================================================ object-mode actions */
  addPrimitive(type: PrimitiveType) {
    this.confirmModal();
    const label = PRIMITIVES.find((p) => p.type === type)!.label;
    if (this.isEditLike && this.active && this.armGuard()) return;
    if (this.isEditLike && this.active) {
      // add into the edited mesh
      this.record(`Add ${label}`);
      const a = this.active;
      const prim = createPrimitive(type);
      const M = this.vp.objectMatrix(a).invert();
      const t = this.vp.cam.target.clone().applyMatrix4(M);
      const off = a.mesh.verts.length;
      a.mesh.clearSelection();
      prim.verts.forEach((p) => { a.mesh.verts.push([p[0] + t.x, p[1] + t.y, p[2] + t.z]); a.mesh.selV.add(a.mesh.verts.length - 1); });
      for (const f of prim.faces) a.mesh.faces.push({ v: f.v.map((v) => v + off), uv: f.uv });
      for (const [x, y] of prim.looseEdges) a.mesh.looseEdges.push([x + off, y + off]);
      a.mesh.changed();
      a.mesh.flush('vert');
      if (this.selectMode === 'face') a.mesh.flush('vert');
      this.changed();
      return;
    }
    if (this.mode !== 'object') this.setMode('object');
    this.record(`Add ${label}`);
    const o = new SceneObject(this.scene.uniqueName(label.replace(/\s/g, '')), createPrimitive(type));
    const t = this.vp.cam.target;
    o.position = [round(t.x), round(t.y), round(t.z)];
    if (this.settings.snap.enabled) o.position = o.position.map((x) => Math.round(x / this.settings.snap.move) * this.settings.snap.move) as V3;
    this.scene.add(o);
    this.changed();
    this.status(`Added ${label}`);
  }

  /** Add an unlit, upright image plane facing the camera's front (+Z), sized `size` on its long side. */
  addReferenceImage(url: string, aspect: number, name = 'Reference') {
    this.confirmModal();
    if (this.mode !== 'object') this.setMode('object');
    this.record('Add reference image');
    const o = new SceneObject(this.scene.uniqueName(name.replace(/\s/g, '') || 'Reference'), createPrimitive('plane'));
    const t = this.vp.cam.target;
    const size = 4;
    o.position = [round(t.x), round(t.y), round(t.z)];
    o.rotation = [Math.PI / 2, 0, 0];
    o.scale = aspect >= 1 ? [size / 2, 1, size / 2 / aspect] : [size / 2 * aspect, 1, size / 2];
    o.material.texture = url;
    o.material.unlit = true;
    o.material.color = '#ffffff';
    o.material.roughness = 1;
    o.material.metalness = 0;
    this.scene.add(o);
    this.changed();
    this.status('Added reference image (unlit plane; lower its opacity in Paint → Texture)');
  }

  deleteObjects() {
    const objs = this.selectedObjects();
    if (!objs.length) return;
    this.record('Delete');
    for (const o of objs) this.scene.remove(o.id);
    this.changed();
  }

  duplicateObjects() {
    const objs = this.selectedObjects();
    if (!objs.length) return;
    this.record('Duplicate');
    this.scene.selected.clear();
    for (const o of objs) {
      const c = SceneObject.fromJSON({ ...o.toJSON(), id: undefined as any });
      c.name = this.scene.uniqueName(o.name.replace(/\.\d+$/, ''));
      this.scene.add(c, false);
      this.scene.selected.add(c.id);
      this.scene.activeId = c.id;
    }
    this.changed();
    this.startTransform('move', 'button', null, null, { skipRecord: true, onCancel: () => this.revertLast() });
  }

  joinObjects() {
    const objs = this.selectedObjects();
    const a = this.active;
    if (objs.length < 2 || !a) { this.status('Select 2+ objects (active receives)'); return; }
    this.record('Join');
    const Ainv = this.vp.objectMatrix(a).invert();
    if (a.armature || objs.some((o) => o.armature)) { this.history.cancelLast(); this.status('Armatures can\'t be joined'); return; }
    for (const o of objs) {
      if (o === a) continue;
      const M = Ainv.clone().multiply(this.vp.objectMatrix(o));
      const m = o.mesh;
      const off = a.mesh.verts.length;
      for (const p of m.verts) { const v = v3(p).applyMatrix4(M); a.mesh.verts.push([v.x, v.y, v.z]); }
      if (m.groups.length || a.mesh.groups.length) {
        // keep vertex groups: map the joined mesh's groups onto the receiver's
        const gmap = m.groups.map((g) => a.mesh.groupIndex(g, true));
        while (a.mesh.vw.length < off) a.mesh.vw.push([]);
        for (let i = 0; i < m.verts.length; i++) a.mesh.vw[off + i] = m.weightsOf(i).map(([g, w]) => [gmap[g], w]);
      }
      for (const f of m.faces) a.mesh.faces.push({ v: f.v.map((x) => x + off), uv: f.uv.map((u) => [u[0], u[1]]), ...(f.pin ? { pin: f.pin.slice() } : {}) });
      for (const [x, y] of m.looseEdges) a.mesh.looseEdges.push([x + off, y + off]);
      for (const k of m.seams) { const [x, y] = parseKey(k); a.mesh.seams.add(ekey(x + off, y + off)); }
      // flip faces if the joined object's transform mirrors geometry
      if (M.determinant() < 0) for (let i = a.mesh.faces.length - m.faces.length; i < a.mesh.faces.length; i++) { a.mesh.faces[i].v.reverse(); a.mesh.faces[i].uv.reverse(); a.mesh.faces[i].pin?.reverse(); }
      this.scene.remove(o.id);
    }
    a.mesh.changed();
    this.scene.selected = new Set([a.id]);
    this.scene.activeId = a.id;
    this.changed();
  }

  /* ================================================================ CAD: booleans, slicing */
  /** Selected mesh objects other than the active one (boolean operands / cutters). */
  boolOperands(): SceneObject[] {
    const a = this.active;
    return this.selectedObjects().filter((o) => o !== a && !o.armature && o.mesh.faces.length > 0);
  }

  /** Mesh of an object with its modifiers applied (what you see). */
  private evaluatedMesh(o: SceneObject): Mesh {
    return o.modifiers.some((m) => m.enabled) ? evaluate(o.mesh, o.modifiers, evalContext(this.scene, o)) : o.mesh;
  }

  /**
   * Destructive boolean: the active object is cut / merged with every other
   * selected mesh object. Cutters are deleted, hidden or kept as wireframes.
   */
  booleanObjects(op: BoolOp, cutters: 'delete' | 'hide' | 'wire' = 'delete') {
    if (this.mode !== 'object') this.setMode('object');
    const a = this.active;
    const label = BOOL_LABEL[op];
    if (!a || a.armature || !a.mesh.faces.length) { this.status('Select the cutters, then the object to cut last (it becomes active)', 4000); return; }
    const others = this.boolOperands();
    if (!others.length) { this.status(`${label}: also select the object(s) to ${op === 'union' ? 'merge with' : op === 'difference' ? 'cut away' : 'intersect with'} ${a.name}`, 4000); return; }
    this.status(`${label}…`, 0);
    // let the busy hint paint before the (possibly long) computation
    setTimeout(() => {
      this.record(`Boolean ${label}`);
      const t0 = performance.now();
      const inv = objMatrix(a).invert();
      const open = [a, ...others].filter((o) => nonManifoldEdges(o === a ? o.mesh : this.evaluatedMesh(o)) > 0).map((o) => o.name);
      let m = a.mesh;
      for (const o of others) m = csgBoolean(m, this.evaluatedMesh(o), op, { matrix: inv.clone().multiply(objMatrix(o)) });
      a.mesh = m;
      m.changed();
      for (const o of others) {
        if (cutters === 'delete') this.scene.remove(o.id);
        else if (cutters === 'hide') o.visible = false;
        else o.display = 'wire';
      }
      this.scene.selected = new Set([a.id]);
      this.scene.activeId = a.id;
      this.changed();
      const ms = Math.round(performance.now() - t0);
      this.status(`${label}: ${m.faces.length} faces · ${ms} ms${open.length ? ` · ${open.join(', ')} ${open.length > 1 ? 'are' : 'is'} not closed, so the result may have holes` : ''}`, open.length ? 7000 : 3500);
    }, 30);
  }

  /** Non-destructive boolean: Boolean modifiers on the active object, one per other selected object (shown as wireframe cutters). */
  addBooleanModifier(op: BoolOp) {
    if (this.mode !== 'object') this.setMode('object');
    const a = this.active;
    if (!a || a.armature) { this.status('Select the cutters, then the object to cut last (it becomes active)', 4000); return; }
    const others = this.boolOperands();
    this.record(`Add Boolean ${BOOL_LABEL[op]}`);
    if (!others.length) { a.modifiers.push({ ...newModifier('boolean'), boolOp: op }); this.changed(); this.status('Boolean modifier added: pick its object in the Modifiers panel', 4000); return; }
    for (const o of others) {
      a.modifiers.push({ ...newModifier('boolean'), boolOp: op, target: o.id });
      if (op !== 'union') o.display = 'wire';
    }
    this.scene.selected = new Set([a.id, ...others.map((o) => o.id)]);
    this.changed();
    this.status(`Live ${BOOL_LABEL[op].toLowerCase()}: move, rotate or edit ${others.length > 1 ? 'the cutters' : others[0].name} and ${a.name} updates. Apply the modifier to make it permanent.`, 5000);
  }

  /** Bounding-box size of an object's mesh in its own space (before object scale). */
  extents(o: SceneObject): V3 {
    if (!o.mesh.verts.length) return [0, 0, 0];
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of o.mesh.verts) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
    return [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
  }

  /** World-space size, surface area and (for closed meshes) volume of the active object, with modifiers. */
  measure() {
    const a = this.active;
    if (!a || a.armature) return;
    const m = this.evaluatedMesh(a).clone();
    const M = objMatrix(a);
    m.verts = m.verts.map((p) => { const v = v3(p).applyMatrix4(M); return [v.x, v.y, v.z] as V3; });
    m.changed();
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (const p of m.verts) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
    const f = (x: number) => (Math.abs(x) >= 100 ? x.toFixed(1) : Math.abs(x) >= 1 ? x.toFixed(3) : x.toPrecision(3));
    const open = nonManifoldEdges(m);
    const size = m.verts.length ? `${f(hi[0] - lo[0])} × ${f(hi[1] - lo[1])} × ${f(hi[2] - lo[2])}` : '—';
    this.status(`${a.name}: ${size} · area ${f(meshArea(m))}${open ? ` · not closed (${open} open edge${open === 1 ? '' : 's'}), no volume` : ` · volume ${f(Math.abs(meshVolume(m)))} · watertight`}`, 8000);
  }

  setObjectDisplay(o: SceneObject, display: 'solid' | 'wire') {
    this.record('Display');
    o.display = display;
    this.changed();
  }

  /** Cut the active object with a plane along one of its axes (live parameters). */
  sliceObject() {
    if (this.mode !== 'object' && !this.isEditLike) this.setMode('object');
    const a = this.active;
    if (!a || a.armature || !a.mesh.faces.length) { this.status('Slice needs a mesh object'); return; }
    let kept = '';
    const params: ParamDef[] = [
      { name: 'Position', value: 0, min: -1, max: 1, step: 0.05, drag: 0.004 },
      { name: 'Axis', value: 1, min: 0, max: 2, step: 1, drag: 0.02, int: true, choices: ['X', 'Y', 'Z'] },
      { name: 'Keep', value: 0, min: 0, max: 2, step: 1, drag: 0.02, int: true, choices: ['both', 'upper', 'lower'] },
      { name: 'Fill cut', value: 1, min: 0, max: 1, step: 1, drag: 0.02, int: true },
    ];
    this.startParamOp('Slice', params, (m, v) => {
      const ax = v[1] as 0 | 1 | 2;
      let lo = Infinity, hi = -Infinity;
      for (const p of m.verts) { lo = Math.min(lo, p[ax]); hi = Math.max(hi, p[ax]); }
      const at = (lo + hi) / 2 + v[0] * (hi - lo) / 2;
      const n: V3 = [0, 0, 0]; n[ax] = 1;
      const { above, below } = csgSlice(m, n, at, v[3] === 1);
      if (v[2] === 1) { kept = 'upper part'; return above; }
      if (v[2] === 2) { kept = 'lower part'; return below; }
      kept = 'both parts';
      return joinMeshes(above, below);
    }, { report: (m) => `Slice: kept ${kept} · ${m.faces.length} faces${kept === 'both parts' ? ' · Separate parts splits them into objects' : ''}` });
  }

  /** Split the active object(s) into one object per connected part. */
  separateParts() {
    if (this.mode !== 'object') this.setMode('object');
    const objs = this.selectedObjects().filter((o) => !o.armature && o.mesh.faces.length);
    if (!objs.length) { this.status('Select a mesh object'); return; }
    this.record('Separate parts');
    let made = 0;
    for (const o of objs) {
      const parts = meshParts(o.mesh);
      if (parts.length < 2) continue;
      o.mesh = parts[0];
      for (const p of parts.slice(1)) {
        const c = new SceneObject(this.scene.uniqueName(o.name.replace(/\.\d+$/, '')), p);
        c.position = [...o.position] as V3; c.rotation = [...o.rotation] as V3; c.scale = [...o.scale] as V3;
        c.material = { ...o.material }; c.smooth = o.smooth;
        c.modifiers = o.modifiers.filter((m) => m.type !== 'boolean').map((m) => ({ ...m, id: Math.random().toString(36).slice(2, 9) }));
        this.scene.add(c, false);
        this.scene.selected.add(c.id);
        made++;
      }
    }
    if (!made) { this.history.cancelLast(); this.status('Nothing to separate: each object is one connected part'); return; }
    this.changed();
    this.status(`Separated ${made} part${made === 1 ? '' : 's'} into new objects`);
  }

  /** Edit mode: boolean between the selected faces (operand) and the rest of the mesh. */
  editBoolean(op: BoolOp) {
    const a = this.editObj;
    if (!a || this.armGuard()) return;
    const m = a.mesh;
    if (!m.selF.size || m.selF.size === m.faces.length) { this.status('Select the faces of the cutting part (e.g. a joined or duplicated shape), not all faces', 4000); return; }
    this.record(`Boolean ${BOOL_LABEL[op]} (edit)`);
    const cut = m.clone(), base = m.clone();
    cut.faces = cut.faces.filter((_, i) => m.selF.has(i));
    base.faces = base.faces.filter((_, i) => !m.selF.has(i));
    for (const x of [cut, base]) { x.looseEdges = []; x.clearSelection(); x.changed(); x.cleanup(); }
    const r = csgBoolean(base, cut, op);
    r.clearSelection();
    a.mesh = r;
    r.changed();
    this.changed();
    this.status(`${BOOL_LABEL[op]}: ${r.faces.length} faces`);
  }

  /** Apply object transform into mesh vertices. */
  applyTransform(which: 'all' | 'rotscale' | 'location' = 'all') {
    const objs = this.selectedObjects();
    if (!objs.length) return;
    this.record('Apply Transform');
    for (const o of objs) {
      const full = this.vp.objectMatrix(o);
      let M: THREE.Matrix4;
      if (which === 'all') M = full;
      else if (which === 'location') M = new THREE.Matrix4().makeTranslation(...o.position);
      else M = new THREE.Matrix4().compose(new THREE.Vector3(), new THREE.Quaternion().setFromEuler(new THREE.Euler(...o.rotation, 'XYZ')), v3(o.scale));
      o.mesh.verts = o.mesh.verts.map((p) => { const v = v3(p).applyMatrix4(M); return [v.x, v.y, v.z] as V3; });
      if (M.determinant() < 0) ops.flipFaces(o.mesh, o.mesh.faces.map((_, i) => i));
      if (which === 'all' || which === 'location') o.position = [0, 0, 0];
      if (which === 'all' || which === 'rotscale') { o.rotation = [0, 0, 0]; o.scale = [1, 1, 1]; }
      o.mesh.changed();
    }
    this.changed();
  }

  /** Move object origin: to geometry centre, or to 3D cursor (view target). */
  setOrigin(to: 'geometry' | 'cursor' | 'bottom') {
    const objs = this.selectedObjects();
    if (!objs.length) return;
    this.record('Set Origin');
    for (const o of objs) {
      if (!o.mesh.verts.length) continue;
      const M = this.vp.objectMatrix(o);
      let newOriginWorld: THREE.Vector3;
      if (to === 'cursor') newOriginWorld = this.vp.cam.target.clone();
      else {
        const box = new THREE.Box3();
        for (const p of o.mesh.verts) box.expandByPoint(v3(p));
        const c = box.getCenter(new THREE.Vector3());
        if (to === 'bottom') c.y = box.min.y;
        newOriginWorld = c.applyMatrix4(M);
      }
      const local = newOriginWorld.clone().applyMatrix4(M.clone().invert());
      o.mesh.verts = o.mesh.verts.map((p) => [p[0] - local.x, p[1] - local.y, p[2] - local.z] as V3);
      o.position = [newOriginWorld.x, newOriginWorld.y, newOriginWorld.z];
      o.mesh.touch();
    }
    this.changed();
  }

  setShading(smooth: boolean) {
    const objs = this.mode === 'object' ? this.selectedObjects() : this.active ? [this.active] : [];
    if (!objs.length) return;
    this.record(smooth ? 'Shade Smooth' : 'Shade Flat');
    for (const o of objs) o.smooth = smooth;
    this.changed();
  }

  addModifier(type: ModifierType) {
    const a = this.active;
    if (!a) return;
    this.record(`Add ${type}`);
    a.modifiers.push(newModifier(type, a.mesh));
    this.changed();
  }

  applyModifiers(id?: string) {
    const a = this.active;
    if (!a) return;
    this.record('Apply Modifier');
    const idx = id ? a.modifiers.findIndex((m) => m.id === id) : a.modifiers.length - 1;
    const toApply = a.modifiers.slice(0, idx + 1).filter((m) => m.enabled);
    const res = evaluate(a.mesh, toApply, evalContext(this.scene, a));
    a.mesh = res === a.mesh ? a.mesh : res;
    a.mesh.clearSelection();
    a.mesh.changed();
    a.modifiers = a.modifiers.slice(idx + 1);
    this.changed();
  }

  /** One-shot remesh of the active object's mesh (edit, sculpt or object mode). */
  remeshOp(mode: RemeshMode) {
    const a = this.active;
    if (!a || !a.mesh.faces.length) { this.status('Remesh needs a mesh with faces'); return; }
    const isVoxel = mode !== 'isotropic';
    const size = defaultRemeshSize(a.mesh, mode === 'blocks' ? 1 / 16 : mode === 'isotropic' ? 1 / 30 : 1 / 48);
    const step = Math.max(0.0005, Math.round(size * 0.2 * 1e4) / 1e4);
    const params: ParamDef[] = [{ name: isVoxel ? 'Voxel size' : 'Edge length', value: size, min: size / 20, max: size * 20, step, drag: step * 0.05, }];
    if (mode === 'voxel') params.push({ name: 'Smooth', value: 1, min: 0, max: 8, step: 1, drag: 0.03, int: true }, { name: 'Project', value: 1, min: 0, max: 1, step: 1, drag: 0.02, int: true });
    if (mode === 'isotropic') params.push({ name: 'Iterations', value: 4, min: 1, max: 12, step: 1, drag: 0.03, int: true }, { name: 'Quads', value: 0, min: 0, max: 1, step: 1, drag: 0.02, int: true });
    const info: RemeshInfo = { size: 0, clamped: false };
    const label = mode === 'voxel' ? 'Voxel Remesh' : mode === 'blocks' ? 'Blocks Remesh' : 'Isotropic Remesh';
    this.startParamOp(label, params, (m, v) => remesh(m, { mode, size: v[0], smooth: v[1], project: v[2] === 1, iterations: v[1], quads: v[2] === 1 }, info),
      { heavy: true, report: (m) => `${label}: ${m.faces.length} faces${info.clamped ? ` (voxel size raised to ${info.size.toFixed(4)} — grid limit)` : ''}` });
  }

  /** One-shot decimate of the active object's mesh. */
  decimateOp(mode: DecimateMode) {
    const a = this.active;
    if (!a || !a.mesh.faces.length) { this.status('Decimate needs a mesh with faces'); return; }
    const before = a.mesh.faces.length;
    let params: ParamDef[];
    if (mode === 'collapse') params = [{ name: 'Ratio', value: 0.5, min: 0.01, max: 1, step: 0.05, drag: 0.002 }, { name: 'Quads', value: 1, min: 0, max: 1, step: 1, drag: 0.02, int: true }];
    else if (mode === 'unsubdivide') params = [{ name: 'Levels', value: 1, min: 1, max: 6, step: 1, drag: 0.03, int: true }];
    else params = [{ name: 'Angle°', value: 5, min: 0.1, max: 60, step: 1, drag: 0.1 }, { name: 'Seams', value: 0, min: 0, max: 1, step: 1, drag: 0.02, int: true }];
    const label = mode === 'collapse' ? 'Decimate' : mode === 'unsubdivide' ? 'Un-subdivide' : 'Planar Decimate';
    this.startParamOp(label, params, (m, v) => {
      if (mode === 'unsubdivide') {
        let r = m; let n = 0;
        for (let i = 0; i < v[0]; i++) { const u = unsubdivide(r); if (!u) break; r = u; n++; }
        if (!n) this.status('Un-subdivide needs an all-quad mesh made by subdividing', 4000);
        return r;
      }
      return decimate(m, mode === 'collapse' ? { mode, ratio: v[0], quads: v[1] === 1 } : { mode, angle: v[0], delimitSeams: v[1] === 1 });
    }, { heavy: true, report: (m) => `${label}: ${before} → ${m.faces.length} faces` });
  }

  /** Convert the evaluated object to a mesh copy and edit the subdivided result (sculpt prep). */
  subdivideForSculpt(levels = 1) {
    const a = this.active;
    if (!a) return;
    this.record('Subdivide Mesh');
    let m = a.mesh;
    for (let i = 0; i < levels; i++) m = evaluate(m, [{ id: 'tmp', type: 'subsurf', enabled: true, levels: 1 }]);
    a.mesh = m;
    a.mesh.changed();
    this.status(`${a.mesh.faces.length} faces`);
    this.changed();
  }

  /* ================================================================ edit-mode actions */
  private armGuard(): boolean {
    if (this.editObj?.armature) { this.status('Not available for armatures — use the bone tools'); return true; }
    return false;
  }

  private editOp(label: string, fn: (m: Mesh) => boolean | void): boolean {
    const a = this.editObj;
    if (!a || this.armGuard()) return false;
    this.confirmModal();
    this.record(label);
    const res = fn(a.mesh);
    if (res === false) { this.history.cancelLast(); this.changed(); return false; }
    this.changed();
    return true;
  }

  extrude(flavor: 'button' | 'key' = 'button') {
    const a = this.editObj;
    if (!a) return;
    if (a.armature) return this.extrudeBone(flavor);
    const m = a.mesh;
    if (!m.selV.size) { this.status('Select something to extrude'); return; }
    this.confirmModal();
    this.record('Extrude');
    const r = this.selectMode === 'face' || (m.selF.size && this.selectMode === 'vert' && [...m.selV].every((v) => m.vertFaces(v).some((f) => m.selF.has(f))))
      ? ops.extrudeFaces(m) : ops.extrudeEdges(m);
    if (this.selectMode === 'face') m.flush('face');
    this.changed();
    const axis: Axis = r.normal ? 'n' : null;
    this.startTransform('move', flavor, axis, r.normal, { skipRecord: true, label: 'Extrude', onCancel: () => this.revertLast() });
  }

  inset() {
    const a = this.editObj;
    if (!a || !a.mesh.selF.size) { this.status('Select faces to inset'); return; }
    this.startParamOp('Inset', [
      { name: 'Amount', value: 0.2, min: 0, max: 0.99, step: 0.05, drag: 0.004 },
      { name: 'Depth', value: 0, min: -10, max: 10, step: 0.05, drag: 0.01 },
    ], (m, v) => { const h = ops.insetFaces(m); h?.set(v[0], v[1]); });
  }

  loopCutAt(k: string) {
    this.loopPreview = null;
    this.startParamOp('Loop Cut', [
      { name: 'Slide', value: 0, min: -0.98, max: 0.98, step: 0.05, drag: 0.005 },
      { name: 'Cuts', value: 1, min: 1, max: 16, step: 1, drag: 0.05, int: true },
    ], (m, v) => { const h = ops.loopCut(m, k, v[1]); if (h && v[1] === 1) h.set(v[0]); });
    this.selectMode = 'edge';
    this.emit('mode');
  }

  /** Loop cut on the selected edge (when not using the tap tool). */
  loopCutSelected() {
    const a = this.editObj;
    if (!a) return;
    const k = [...a.mesh.selE][0];
    if (!k) { this.setTool('loopcut'); this.status('Tap an edge to cut a loop across it'); return; }
    this.loopCutAt(k);
  }

  subdivide() {
    const a = this.editObj;
    if (!a) return;
    if (this.selectMode !== 'face' && a.mesh.selE.size && !a.mesh.selF.size) {
      this.startParamOp('Subdivide Edges', [{ name: 'Cuts', value: 1, min: 1, max: 10, step: 1, drag: 0.03, int: true }], (m, v) => ops.subdivideEdges(m, v[0]));
      return;
    }
    if (!a.mesh.selF.size) { this.status('Select faces or edges'); return; }
    this.startParamOp('Subdivide', [{ name: 'Smooth', value: 0, min: 0, max: 1, step: 0.1, drag: 0.004 }], (m, v) => { ops.subdivideFaces(m); if (v[0] > 0) ops.smoothVerts(m, [...m.selV], v[0], 1); });
  }

  /** Bevel selected edges (or vertices in vertex mode when no edges are selected). */
  bevel(vertexOnly?: boolean) {
    const a = this.editObj;
    if (!a) return;
    const m = a.mesh;
    const vOnly = vertexOnly ?? (this.selectMode === 'vert' && m.selE.size === 0);
    if (vOnly ? !m.selV.size : !m.selE.size) { this.status(vOnly ? 'Select vertices to bevel' : 'Select edges to bevel'); return; }
    // default width: 15% of the average selected edge length
    let tot = 0, n = 0;
    for (const k of m.selE) { const [x, y] = parseKey(k); const p = m.verts[x], q = m.verts[y]; tot += Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); n++; }
    if (!n) for (const v of m.selV) for (const u of m.vertNeighbors(v)) { const p = m.verts[v], q = m.verts[u]; tot += Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]); n++; }
    const base = n ? tot / n : 1;
    const w0 = Math.round(base * 0.15 * 1000) / 1000 || 0.05;
    this.startParamOp(vOnly ? 'Bevel Vertices' : 'Bevel', [
      { name: 'Width', value: w0, min: 0, max: base * 10, step: Math.max(0.001, Math.round(base * 0.02 * 1000) / 1000), drag: Math.max(0.0005, this.vp.cam.worldPerPixel(this.vp.height) * 0.5) },
      { name: 'Segments', value: 1, min: 1, max: 12, step: 1, drag: 0.03, int: true },
    ], (mm, v) => { bevelOp(mm, { width: v[0], segments: v[1], vertexOnly: vOnly }); });
    this.selectMode = 'face';
    this.emit('mode');
  }

  /** Knife: drag a straight line across the mesh; faces it crosses are cut. */
  private knifeHandler(x: number, y: number, p: PInfo): ToolHandler {
    const r = this.pickRadius(p);
    const snapV = this.pickVertex(x, y, r);
    const start = snapV >= 0 ? this.screenOf(snapV) : { x, y };
    this.knifeLine = { x0: start.x, y0: start.y, x1: start.x, y1: start.y, hits: [] };
    let cur = { x, y };
    const update = (mx: number, my: number, mp: PInfo) => {
      const ev = this.pickVertex(mx, my, this.pickRadius(mp));
      cur = ev >= 0 ? this.screenOf(ev) : { x: mx, y: my };
      const hits = this.knifeHits(start.x, start.y, cur.x, cur.y, snapV, ev);
      this.knifeLine = { x0: start.x, y0: start.y, x1: cur.x, y1: cur.y, hits: hits.map((h) => ({ x: h.sx, y: h.sy })) };
      this.vp.requestRender();
    };
    return {
      move: (mx, my, mp) => update(mx, my, mp),
      end: (ex, ey, ep) => {
        update(ex, ey, ep);
        const ev = this.pickVertex(ex, ey, this.pickRadius(ep));
        const hits = this.knifeHits(start.x, start.y, cur.x, cur.y, snapV, ev);
        this.knifeLine = null;
        if (hits.length < 2) { this.vp.requestRender(); if (Math.hypot(ex - x, ey - y) > 8) this.status('Knife: the line must cross at least two edges of a face'); return; }
        let cuts = 0;
        this.editOp('Knife', (m) => { cuts = ops.knifeCut(m, hits.map((h) => h.hit)); if (!cuts) { this.status('Knife: nothing to cut'); return false; } });
        if (cuts) { this.selectMode = 'edge'; this.emit('mode'); this.status(`Knife: ${cuts} face${cuts > 1 ? 's' : ''} cut`); }
      },
      cancel: () => { this.knifeLine = null; this.vp.requestRender(); },
    };
  }

  private screenOf(v: number) {
    const a = this.editObj!;
    const s = this.vp.project(v3(a.mesh.verts[v]).applyMatrix4(this.vp.objectMatrix(a)));
    return { x: s.x, y: s.y };
  }

  /** Intersections of the screen segment with visible mesh edges, ordered along the line. */
  private knifeHits(x0: number, y0: number, x1: number, y1: number, startV: number, endV: number) {
    const a = this.editObj!;
    const m = a.mesh;
    const P = this.projected()!;
    const M = this.vp.objectMatrix(a);
    const out: { s: number; sx: number; sy: number; hit: ops.KnifeHit }[] = [];
    if (startV >= 0) out.push({ s: 0, sx: x0, sy: y0, hit: { vert: startV } });
    if (endV >= 0 && endV !== startV) out.push({ s: 1, sx: x1, sy: y1, hit: { vert: endV } });
    const dx = x1 - x0, dy = y1 - y0;
    if (Math.hypot(dx, dy) < 4) return out;
    for (const e of m.edges) {
      if (e.a === startV || e.b === startV || e.a === endV || e.b === endV) continue;
      const ax = P.pts[e.a * 2], ay = P.pts[e.a * 2 + 1], bx = P.pts[e.b * 2], by = P.pts[e.b * 2 + 1];
      const ex = bx - ax, ey = by - ay;
      const den = dx * ey - dy * ex;
      if (Math.abs(den) < 1e-9) continue;
      const s = ((ax - x0) * ey - (ay - y0) * ex) / den;
      const u = ((ax - x0) * dy - (ay - y0) * dx) / den;
      if (s < 0 || s > 1 || u < 0 || u > 1) continue;
      const sx = x0 + dx * s, sy = y0 + dy * s;
      // perspective-correct parameter: closest point on the 3D edge to the view ray
      const A = v3(m.verts[e.a]).applyMatrix4(M), B = v3(m.verts[e.b]).applyMatrix4(M);
      const ray = this.vp.ray(sx, sy).ray;
      const t = closestOnSegment(ray.origin, ray.direction, A, B);
      const W = A.clone().lerp(B, t);
      if (!this.vp.settings.xray && !this.vp.isVisible(W)) continue;
      if (t < 0.02) out.push({ s, sx, sy, hit: { vert: e.a } });
      else if (t > 0.98) out.push({ s, sx, sy, hit: { vert: e.b } });
      else out.push({ s, sx, sy, hit: { a: e.a, b: e.b, t } });
    }
    out.sort((p, q) => p.s - q.s);
    // drop duplicate consecutive vertex hits
    return out.filter((h, i) => i === 0 || h.hit.vert === undefined || h.hit.vert !== out[i - 1].hit.vert);
  }

  merge(at: 'center' | 'first' = 'center') { this.editOp('Merge', (m) => { if (m.selV.size < 2) { this.status('Select 2+ vertices'); return false; } ops.mergeAtCenter(m, at); }); }
  mergeByDistance() {
    const a = this.editObj;
    if (!a) return;
    let removed = 0;
    this.startParamOp('Merge by Distance', [{ name: 'Distance', value: 0.001, min: 0, max: 1, step: 0.001, drag: 0.0005 }], (m, v) => { removed = ops.mergeByDistance(m, v[0], m.selV.size > 0); });
    this.status(`Removed ${removed} vertices`);
  }
  fill() { this.editOp('Fill', (m) => { const ok = ops.fill(m); if (!ok) this.status('Select 2+ vertices'); return ok; }); if (this.selectMode !== 'face' && this.active) this.active.mesh.flush(this.selectMode === 'edge' ? 'vert' : 'vert'); }
  deleteElements(kind: 'vert' | 'edge' | 'face' | 'onlyfaces' | 'dissolve' = this.selectMode) {
    this.editOp('Delete', (m) => {
      if (kind === 'onlyfaces') ops.deleteOnlyFaces(m);
      else if (kind === 'dissolve') { if (!ops.dissolveFaces(m)) { this.status('Dissolve needs 2+ connected faces with a single outline'); return false; } }
      else ops.deleteSelection(m, kind);
    });
  }
  flipNormals() { this.editOp('Flip Normals', (m) => ops.flipFaces(m)); }
  recalcNormals() { this.editOp('Recalculate Normals', (m) => ops.recalcNormals(m, m.selF.size > 0)); }
  triangulate() { this.editOp('Triangulate', (m) => ops.triangulate(m)); }
  connect() { this.editOp('Connect', (m) => { const n = ops.connectVerts(m); if (!n && m.selV.size !== 2) { this.status('Select vertices that share a face'); return false; } }); }
  bridge() { this.editOp('Bridge', (m) => { if (!ops.bridgeEdgeLoops(m)) { this.status('Select two edge loops with the same vertex count'); return false; } }); this.selectMode = 'face'; this.emit('mode'); }
  splitSel() { this.editOp('Split', (m) => ops.splitSelection(m)); }
  smooth() {
    this.startParamOp('Smooth Vertices', [{ name: 'Factor', value: 0.5, min: 0, max: 1, step: 0.05, drag: 0.004 }, { name: 'Repeat', value: 1, min: 1, max: 20, step: 1, drag: 0.03, int: true }],
      (m, v) => ops.smoothVerts(m, ops.selectedVerts(m), v[0], v[1]));
  }
  spin() {
    const a = this.editObj;
    if (!a) return;
    if (!a.mesh.selE.size) { this.status('Select a profile (edges) to spin'); return; }
    this.startParamOp('Spin', [
      { name: 'Angle°', value: 360, min: -360, max: 360, step: 15, drag: 0.5 },
      { name: 'Steps', value: 16, min: 1, max: 128, step: 1, drag: 0.05, int: true },
      { name: 'Axis', value: 1, min: 0, max: 2, step: 1, drag: 0.02, int: true, choices: ['X', 'Y', 'Z'] },
    ], (m, v) => { if (!ops.spin(m, v[0], v[1], v[2] as 0 | 1 | 2)) this.status('Select a profile (edges) to spin'); });
    this.selectMode = 'face'; this.emit('mode');
  }
  poke() {
    const a = this.editObj;
    if (!a || !a.mesh.selF.size) { this.status('Select faces to poke'); return; }
    this.startParamOp('Poke Faces', [{ name: 'Offset', value: 0, min: -10, max: 10, step: 0.01, drag: 0.002 }], (m, v) => { ops.pokeFaces(m, v[0]); });
  }
  shrinkFatten() {
    const a = this.editObj;
    if (!a || !a.mesh.selV.size) { this.status('Select something first'); return; }
    this.startParamOp('Shrink/Fatten', [{ name: 'Distance', value: 0.05, min: -10, max: 10, step: 0.01, drag: 0.002 }], (m, v) => ops.shrinkFatten(m, v[0]));
  }
  randomize() {
    const a = this.editObj;
    if (!a || !a.mesh.selV.size) { this.status('Select something first'); return; }
    this.startParamOp('Randomize', [
      { name: 'Amount', value: 0.02, min: 0, max: 10, step: 0.005, drag: 0.001 },
      { name: 'Seed', value: 1, min: 0, max: 9999, step: 1, drag: 0.05, int: true },
      { name: 'Normal only', value: 0, min: 0, max: 1, step: 1, drag: 0.02, int: true },
    ], (m, v) => ops.randomizeVerts(m, v[0], v[1], v[2] === 1));
  }
  duplicateElements() {
    const a = this.editObj;
    if (!a || !a.mesh.selV.size || this.armGuard()) return;
    this.confirmModal();
    this.record('Duplicate');
    ops.duplicateSelection(a.mesh);
    if (this.selectMode === 'face') a.mesh.flush('face');
    this.changed();
    this.startTransform('move', 'button', null, null, { skipRecord: true, onCancel: () => this.revertLast() });
  }
  separate() {
    const a = this.editObj;
    if (this.armGuard()) return;
    if (!a || !a.mesh.selF.size) { this.status('Select faces to separate'); return; }
    this.record('Separate');
    const m = a.mesh;
    const part = m.clone();
    // part keeps selected faces only
    const sel = new Set(m.selF);
    part.faces = part.faces.filter((_, i) => sel.has(i));
    part.looseEdges = [];
    part.clearSelection();
    part.changed();
    part.cleanup();
    m.faces = m.faces.filter((_, i) => !sel.has(i));
    m.clearSelection();
    m.changed();
    m.cleanup();
    const o = new SceneObject(this.scene.uniqueName(a.name), part);
    o.position = [...a.position] as V3; o.rotation = [...a.rotation] as V3; o.scale = [...a.scale] as V3;
    o.material = { ...a.material }; o.smooth = a.smooth;
    this.scene.add(o, false);
    this.changed();
    this.status(`Separated into ${o.name}`);
  }

  selectAll() {
    if (this.mode === 'pose' && this.armObj) { const arm = this.armObj.armature!; arm.selected = arm.selected.length === arm.bones.length ? [] : arm.bones.map((_, i) => i); arm.active = arm.selected.includes(arm.active) ? arm.active : arm.selected[0] ?? -1; this.changed(); return; }
    const a = this.editObj; if (a) { const m = a.mesh; if (m.selV.size === m.verts.length && m.verts.length) m.clearSelection(); else m.selectAll(this.selectMode); this.changed(); } else if (this.mode === 'object') { if (this.scene.selected.size === this.scene.objects.length) this.scene.selected.clear(); else this.scene.objects.forEach((o) => this.scene.selected.add(o.id)); this.changed(); } }
  selectNone() {
    if (this.mode === 'pose' && this.armObj) { this.armObj.armature!.selected = []; this.changed(); return; }
    const a = this.editObj; if (a) { a.mesh.clearSelection(); this.changed(); } else { this.scene.selected.clear(); this.changed(); } }
  selectInvert() { const a = this.editObj; if (a) { ops.invertSelection(a.mesh, this.selectMode); this.changed(); } }
  selectLinked() { const a = this.editObj; if (a) { ops.selectLinked(a.mesh, this.selectMode); this.changed(); } }
  selectGrow() { const a = this.editObj; if (a) { ops.growSelection(a.mesh); this.changed(); } }
  selectShrink() { const a = this.editObj; if (a) { ops.shrinkSelection(a.mesh); this.changed(); } }
  selectLoop() {
    const a = this.editObj;
    if (!a) return;
    const m = a.mesh;
    const keys = [...m.selE];
    if (!keys.length) { this.status('Select an edge first (double-tap an edge for its loop)'); return; }
    for (const k of keys) for (const e of ops.edgeLoop(m, k)) m.selE.add(e);
    m.flush('edge');
    if (this.selectMode === 'vert') m.flush('vert');
    this.changed();
  }
  selectRing() {
    const a = this.editObj;
    if (!a) return;
    const m = a.mesh;
    const keys = [...m.selE];
    if (!keys.length) return;
    m.selE.clear();
    for (const k of keys) for (const [x, y] of ops.edgeRing(m, k).edges) m.selE.add(ekey(x, y));
    m.flush('edge');
    this.selectMode = 'edge';
    this.emit('mode');
    this.changed();
  }
  markSeam(on: boolean) {
    let touched: number[] = [];
    const ok = this.editOp(on ? 'Mark Seam' : 'Clear Seam', (m) => {
      if (!m.selE.size) { this.status('Select edges'); return false; }
      touched = [...new Set([...m.selE].flatMap((k) => m.edge(k)?.faces ?? []))];
      ops.markSeams(m, on);
    });
    if (ok && this.settings.liveUnwrap && touched.length) {
      const m = this.editObj!.mesh;
      const r = uvOps.liveUnwrap(m, uvOps.chartsOf(m, touched));
      this.changed();
      if (r.solved) this.status(`Live unwrap: ${r.solved} island${r.solved > 1 ? 's' : ''} updated${r.skipped ? ` · ${r.skipped} skipped (closed or not unwrapped yet)` : ''}`);
      else if (r.skipped) this.status('Live unwrap: nothing to update — the part is closed or has no UVs yet (Unwrap once first)', 4000);
    }
  }

  setLiveUnwrap(on: boolean) { this.settings.liveUnwrap = on; this.emit('mode'); this.uvRedraw(); this.status(on ? 'Live unwrap on: moving pins or changing seams re-solves the islands' : 'Live unwrap off'); }
  snapCenterX() { this.editOp('Snap to X=0', (m) => ops.snapToCenterX(m)); }

  /* ================================================================ rigging */
  addArmature() {
    this.confirmModal();
    if (this.mode !== 'object') this.setMode('object');
    this.record('Add Armature');
    const { mesh, arm } = rig.singleBoneArmature();
    const o = new SceneObject(this.scene.uniqueName('Armature'), mesh);
    o.armature = arm;
    const t = this.vp.cam.target;
    o.position = [round(t.x), round(t.y), round(t.z)];
    this.scene.add(o);
    this.changed();
    this.status('Added armature · Edit mode: select a joint and extrude (E) to grow bones');
  }

  private armEditOp(label: string, fn: (m: Mesh, arm: rig.Armature, o: SceneObject) => boolean | void): boolean {
    const o = this.editObj;
    if (!o?.armature) return false;
    this.confirmModal();
    this.record(label);
    const res = fn(o.mesh, o.armature, o);
    if (res === false) { this.history.cancelLast(); this.changed(); return false; }
    this.changed();
    return true;
  }

  /** Grow a new bone from every selected joint, then move the new tips. */
  extrudeBone(flavor: 'button' | 'key' = 'button') {
    const o = this.editObj;
    if (!o?.armature) return;
    const m = o.mesh, arm = o.armature;
    if (!m.selV.size) { this.status('Select a joint to extrude from'); return; }
    this.confirmModal();
    this.record('Extrude Bone');
    const tips: number[] = [];
    for (const j of [...m.selV]) {
      const pb = arm.bones.findIndex((b) => b.tail === j);
      const hb = pb < 0 ? arm.bones.findIndex((b) => b.head === j) : -1;
      const parent = pb >= 0 ? pb : hb >= 0 ? arm.bones[hb].parent : -1;
      const nv = m.addVert(m.verts[j]);
      const base = pb >= 0 ? arm.bones[pb].name.replace(/\.\d{3}(?=([._][LR])?$)/, '') : 'Bone';
      arm.bones.push({ name: rig.uniqueBoneName(arm, base), parent, head: j, tail: nv, roll: 0, deform: true, pose: rig.identityPose() });
      tips.push(nv);
    }
    rig.syncJointMesh(m, arm);
    m.selV = new Set(tips.map((_, i) => m.verts.length - tips.length + i));
    m.flush('vert');
    this.changed();
    this.startTransform('move', flavor, null, null, { skipRecord: true, label: 'Extrude bone', onCancel: () => this.revertLast() });
  }

  /** A new, unparented bone at the view centre. */
  addBone() {
    this.armEditOp('Add Bone', (m, arm, o) => {
      const t = this.vp.cam.target.clone().applyMatrix4(this.vp.objectMatrix(o).invert());
      const len = arm.bones.length ? arm.bones.reduce((a, b) => a + rig.boneLength(m, b), 0) / arm.bones.length : 1;
      const h = m.addVert([t.x, t.y, t.z]);
      const tl = m.addVert([t.x, t.y + (len || 1), t.z]);
      arm.bones.push({ name: rig.uniqueBoneName(arm, 'Bone'), parent: -1, head: h, tail: tl, roll: 0, deform: true, pose: rig.identityPose() });
      m.clearSelection();
      m.selV.add(h); m.selV.add(tl);
      rig.syncJointMesh(m, arm);
    });
  }

  /** Bones with both joints selected, or (single joints) the bones ending there. */
  private editBoneSelection(m: Mesh, arm: rig.Armature): number[] {
    const full = rig.selectedEditBones(m, arm);
    if (full.length) return full;
    return arm.bones.map((b, i) => (m.selV.has(b.tail) ? i : -1)).filter((i) => i >= 0);
  }

  deleteBonesOp() {
    this.armEditOp('Delete Bones', (m, arm) => {
      const del = this.editBoneSelection(m, arm);
      if (!del.length) { this.status('Select bones to delete'); return false; }
      rig.deleteBones(m, arm, new Set(del));
      m.clearSelection();
      this.status(`Deleted ${del.length} bone${del.length > 1 ? 's' : ''}`);
    });
  }

  subdivideBones(cuts = 1) {
    this.armEditOp('Subdivide Bones', (m, arm) => {
      const sel = this.editBoneSelection(m, arm);
      if (!sel.length) { this.status('Select bones to subdivide'); return false; }
      for (const i of sel) {
        let cur = i;
        const b0 = arm.bones[i];
        const h = m.verts[b0.head], t = m.verts[b0.tail], tail = b0.tail;
        const children = arm.bones.map((b, k) => (b.parent === i ? k : -1)).filter((k) => k >= 0);
        for (let c = 1; c <= cuts; c++) {
          const f = c / (cuts + 1);
          const mid = m.addVert([h[0] + (t[0] - h[0]) * f, h[1] + (t[1] - h[1]) * f, h[2] + (t[2] - h[2]) * f]);
          arm.bones[cur].tail = mid;
          arm.bones.push({ name: rig.uniqueBoneName(arm, b0.name.replace(/\.\d{3}(?=([._][LR])?$)/, '')), parent: cur, head: mid, tail, roll: b0.roll, deform: b0.deform, pose: rig.identityPose() });
          cur = arm.bones.length - 1;
          m.selV.add(mid);
        }
        for (const k of children) arm.bones[k].parent = cur;
      }
      rig.syncJointMesh(m, arm);
    });
  }

  /** Mirror bones on +X to −X (Name.L → Name.R), creating or updating partners. */
  symmetrizeBones() {
    this.armEditOp('Symmetrize', (m, arm) => {
      const eps = 1e-4;
      const ends = (b: rig.Bone) => [m.verts[b.head][0], m.verts[b.tail][0]];
      const src = rig.boneOrder(arm).filter((i) => { const [a, c] = ends(arm.bones[i]); return a >= -eps && c >= -eps && (a > eps || c > eps); });
      if (!src.length) { this.status('No bones on the +X side'); return false; }
      const jointMap = new Map<number, number>();
      const mirrorJoint = (j: number) => {
        const p = m.verts[j];
        if (Math.abs(p[0]) <= eps) return j;
        let k = jointMap.get(j);
        if (k !== undefined) return k;
        k = m.verts.findIndex((q) => Math.hypot(q[0] + p[0], q[1] - p[1], q[2] - p[2]) < eps);
        if (k < 0) k = m.addVert([-p[0], p[1], p[2]]);
        jointMap.set(j, k);
        return k;
      };
      let made = 0;
      for (const i of src) {
        const b = arm.bones[i];
        if (rig.flipName(b.name) === b.name) b.name = rig.uniqueBoneName(arm, `${b.name}.L`);
        const mname = rig.flipName(b.name);
        const ph = mirrorJoint(b.head), pt = mirrorJoint(b.tail);
        let pi = arm.bones.findIndex((x) => x.name === mname);
        const parentName = b.parent >= 0 ? arm.bones[b.parent].name : null;
        const mp = parentName === null ? -1 : Math.max(arm.bones.findIndex((x) => x.name === rig.flipName(parentName)), -1);
        if (pi < 0) { arm.bones.push({ name: mname, parent: mp, head: ph, tail: pt, roll: -b.roll, deform: b.deform, pose: rig.identityPose() }); made++; }
        else {
          const mb = arm.bones[pi];
          m.verts[mb.head] = [-m.verts[b.head][0], m.verts[b.head][1], m.verts[b.head][2]];
          m.verts[mb.tail] = [-m.verts[b.tail][0], m.verts[b.tail][1], m.verts[b.tail][2]];
          mb.parent = mp; mb.roll = -b.roll;
          pi = -1;
        }
      }
      // mirror IK settings onto the partners
      for (const i of src) {
        const b = arm.bones[i];
        if (!b.ik) continue;
        const pi = arm.bones.findIndex((x) => x.name === rig.flipName(b.name));
        const mirrorIdx = (k: number) => (k < 0 ? -1 : Math.max(-1, arm.bones.findIndex((x) => x.name === rig.flipName(arm.bones[k].name))));
        if (pi >= 0 && pi !== i) arm.bones[pi].ik = { ...b.ik, target: mirrorIdx(b.ik.target), pole: mirrorIdx(b.ik.pole), poleAngle: -b.ik.poleAngle };
      }
      rig.syncJointMesh(m, arm);
      this.status(made ? `Mirrored ${made} bone${made > 1 ? 's' : ''} to −X` : 'Updated mirrored bones');
    });
  }

  /** Rename a bone and the matching vertex groups of every mesh it deforms. */
  renameBone(o: SceneObject, i: number, name: string) {
    const arm = o.armature!;
    const old = arm.bones[i]?.name;
    name = name.trim();
    if (!old || !name || name === old) return;
    this.record('Rename Bone');
    if (arm.bones.some((b, k) => k !== i && b.name === name)) name = rig.uniqueBoneName(arm, name);
    arm.bones[i].name = name;
    rig.renameTracks(arm, old, name);
    for (const ob of this.scene.objects) {
      if (!ob.modifiers.some((md) => md.type === 'armature' && md.target === o.id)) continue;
      const g = ob.mesh.groups.indexOf(old);
      if (g >= 0) { ob.mesh.groups[g] = name; ob.mesh.weightsChanged(); }
    }
    if (this.weightGroup === old) this.weightGroup = name;
    this.changed();
  }

  setBoneParent(o: SceneObject, i: number, parent: number) {
    const arm = o.armature!;
    if (parent === i || (parent >= 0 && rig.isAncestor(arm, i, parent))) { this.status('That would make a loop'); return; }
    this.record('Set Parent');
    arm.bones[i].parent = parent;
    this.changed();
  }

  setBoneProp(o: SceneObject, i: number, label: string, f: (b: rig.Bone) => void) {
    this.record(label);
    f(o.armature!.bones[i]);
    o.mesh.touch();
    this.changed();
  }

  /** Pose mode: select the bone under the pointer. */
  private selectBoneAt(x: number, y: number, p: PInfo, op: SelOp) {
    const o = this.armObj;
    if (!o) return;
    const arm = o.armature!;
    const b = this.vp.pickBone(o, x, y, this.pickRadius(p));
    if (b < 0) { if (op === 'set') { arm.selected = []; } this.changed(); return; }
    if (op === 'set') arm.selected = [b];
    else if (op === 'add') arm.selected = arm.selected.includes(b) && arm.active === b ? arm.selected.filter((x) => x !== b) : [...new Set([...arm.selected, b])];
    else arm.selected = arm.selected.filter((x) => x !== b);
    arm.active = arm.selected.includes(b) ? b : arm.selected[0] ?? -1;
    this.changed();
  }

  /** Make a bone the selected / active one (bone list in the panel). */
  pickBoneFromList(o: SceneObject, i: number) {
    const arm = o.armature!;
    arm.active = i;
    if (this.mode === 'pose') arm.selected = [i];
    if (this.mode === 'edit' && this.editObj === o) { const b = arm.bones[i]; o.mesh.clearSelection(); o.mesh.selV.add(b.head); o.mesh.selV.add(b.tail); o.mesh.flush('vert'); }
    this.changed();
  }

  /** Reset the pose of the selected bones (or all) to rest. */
  clearPose(all = false) {
    const o = this.armObj;
    if (!o) return;
    const arm = o.armature!;
    const ids = all || !arm.selected.length ? arm.bones.map((_, i) => i) : arm.selected;
    this.record(all ? 'Clear Pose' : 'Clear Bone Pose');
    for (const i of ids) arm.bones[i].pose = rig.identityPose();
    o.mesh.touch();
    this.changed();
  }

  /** Armature objects in the scene, the selected / active one first. */
  armatures(): SceneObject[] {
    const all = this.scene.objects.filter((o) => o.armature);
    return all.sort((a, b) => (this.scene.selected.has(b.id) ? 1 : 0) - (this.scene.selected.has(a.id) ? 1 : 0));
  }

  /** The armature a mesh is bound to (its first enabled Armature modifier). */
  armatureOf(o: SceneObject | null): SceneObject | null {
    const md = o?.modifiers.find((m) => m.type === 'armature' && m.target);
    const a = md ? this.scene.byId(md.target!) : null;
    return a?.armature ? a : null;
  }

  /**
   * Bind the selected meshes to an armature (the selected one, else the only
   * one) with an Armature modifier; optionally compute automatic weights.
   */
  bindToArmature(weights: boolean, armId?: string) {
    this.confirmModal();
    const armObj = armId ? this.scene.byId(armId) : this.selectedObjects().find((o) => o.armature) ?? (this.armatures().length === 1 ? this.armatures()[0] : null);
    if (!armObj?.armature) { this.status(this.armatures().length ? 'Select the armature too (or pick one from the Rig menu)' : 'Add an armature first'); return; }
    const meshes = this.selectedObjects().filter((o) => !o.armature && o.mesh.verts.length);
    if (!meshes.length) { this.status('Select the mesh to bind'); return; }
    if (!armObj.armature.bones.some((b) => b.deform)) { this.status('The armature has no deform bones'); return; }
    this.record(weights ? 'Bind (automatic weights)' : 'Bind to armature');
    for (const o of meshes) {
      o.modifiers = o.modifiers.filter((m) => m.type !== 'armature');
      const md = newModifier('armature');
      md.target = armObj.id;
      o.modifiers.unshift(md);
      if (weights) autoWeights(o.mesh, armObj.mesh, armObj.armature, meshToArmature(o, armObj));
      else for (const b of armObj.armature.bones) if (b.deform) o.mesh.groupIndex(b.name, true);
    }
    this.changed();
    this.status(`Bound ${meshes.length} mesh${meshes.length > 1 ? 'es' : ''} to ${armObj.name}${weights ? ' with automatic weights' : ' · paint weights in Weight mode'}`, 4000);
  }

  unbind() {
    const meshes = this.selectedObjects().filter((o) => o.modifiers.some((m) => m.type === 'armature'));
    if (!meshes.length) { this.status('Selected meshes aren\'t bound'); return; }
    this.record('Unbind');
    for (const o of meshes) o.modifiers = o.modifiers.filter((m) => m.type !== 'armature');
    this.changed();
  }

  setBoneIK(o: SceneObject, i: number, patch: Partial<rig.IKConstraint> | null) {
    const arm = o.armature!;
    const b = arm.bones[i];
    this.record(patch ? 'IK constraint' : 'Remove IK');
    if (!patch) delete b.ik;
    else {
      b.ik = { enabled: true, target: -1, chain: 2, pole: -1, poleAngle: 0, ...(b.ik ?? {}), ...patch };
      if (b.ik.target >= 0 && !rig.validIK(arm, i)) this.status('That target is moved by the chain itself — use an unparented control bone');
    }
    o.mesh.touch();
    this.changed();
  }

  /** Make an unparented, non-deforming control bone at the selected bone's tip and use it as its IK target. */
  addIKTarget(o: SceneObject, i: number) {
    const arm = o.armature!, m = o.mesh;
    const b = arm.bones[i];
    this.record('Add IK target');
    const ev = rig.evalArmature(m, arm);
    const tip = new THREE.Vector3(0, rig.boneLength(m, b), 0).applyMatrix4(ev.posed[i]);
    const len = Math.max(0.05, rig.boneLength(m, b) * 0.4);
    const h = m.addVert([tip.x, tip.y, tip.z]);
    const t = m.addVert([tip.x, tip.y, tip.z + len]);
    const base = b.name.replace(/([._][LR])$/, '');
    const side = b.name.match(/([._][LR])$/)?.[1] ?? '';
    arm.bones.push({ name: rig.uniqueBoneName(arm, `IK_${base}${side}`), parent: -1, head: h, tail: t, roll: 0, deform: false, pose: rig.identityPose() });
    rig.syncJointMesh(m, arm);
    b.ik = { enabled: true, target: arm.bones.length - 1, chain: b.ik?.chain ?? 2, pole: b.ik?.pole ?? -1, poleAngle: b.ik?.poleAngle ?? 0 };
    this.changed();
    this.status('Added an IK target bone — move it in Pose mode');
  }

  /* ================================================================ rig templates */
  /**
   * Add a premade rig. With meshes selected (and `fit`), the skeleton is fitted
   * to their combined shape, placed at their feet, optionally given controls
   * and bound with automatic weights: a one-step auto-rig.
   */
  addRigTemplate(id: rigT.TemplateId, opts: rigT.TemplateOptions & { fit?: boolean; controls?: boolean; bind?: boolean } = {}) {
    this.confirmModal();
    if (this.mode !== 'object') this.setMode('object');
    const meshes = opts.fit === false ? [] : this.selectedObjects().filter((o) => !o.armature && o.mesh.verts.length);
    // world-space points of the meshes (subsampled for very dense meshes)
    const world: V3[] = [];
    for (const o of meshes) {
      const M = this.vp.objectMatrix(o);
      const step = Math.max(1, Math.floor(o.mesh.verts.length / 20000));
      const v = new THREE.Vector3();
      for (let i = 0; i < o.mesh.verts.length; i += step) { v.set(...o.mesh.verts[i]).applyMatrix4(M); world.push([v.x, v.y, v.z]); }
    }
    const t = rigT.RIG_TEMPLATES.find((x) => x.id === id)!;
    this.record(`Add ${t.label} rig`);
    let origin: V3;
    if (world.length) {
      const b = rigT.pointsBounds(world);
      origin = [(b.min[0] + b.max[0]) / 2, b.min[1], (b.min[2] + b.max[2]) / 2];
    } else {
      const c = this.vp.cam.target;
      origin = [round(c.x), round(c.y), round(c.z)];
    }
    const local = world.map((p) => [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]] as V3);
    const { mesh, arm } = rigT.buildArmature(rigT.templateBones(id, opts, local), id);
    const o = new SceneObject(this.scene.uniqueName(`${t.label.split(' ')[0]}Rig`), mesh);
    o.armature = arm;
    o.position = origin;
    const gen = opts.controls !== false ? rigT.generateControls(mesh, arm) : 0;
    this.scene.add(o);
    let bound = 0;
    if (opts.bind !== false && meshes.length) {
      for (const m of meshes) {
        m.modifiers = m.modifiers.filter((x) => x.type !== 'armature');
        const md = newModifier('armature');
        md.target = o.id;
        m.modifiers.unshift(md);
        autoWeights(m.mesh, o.mesh, arm, meshToArmature(m, o));
        bound++;
      }
    }
    this.scene.selected = new Set([o.id]);
    this.scene.activeId = o.id;
    this.changed();
    const parts = [`${t.label} rig: ${arm.bones.length} bones`];
    if (gen) parts.push(`${gen} IK limb${gen > 1 ? 's' : ''}`);
    if (bound) parts.push(`bound ${bound} mesh${bound > 1 ? 'es' : ''}`);
    else if (!meshes.length) parts.push('select a mesh first to fit and bind automatically');
    this.status(parts.join(' · '), 5000);
  }

  /** Rigify-style generate: root, IK controls and poles for limbs tagged arm / leg. */
  generateRigControls() {
    const o = this.armObj;
    if (!o) { this.status('Select an armature'); return; }
    if (this.mode === 'edit') this.setMode('object');
    this.record('Generate controls');
    const n = rigT.generateControls(o.mesh, o.armature!);
    o.mesh.touch();
    this.changed();
    this.status(n ? `Generated controls for ${n} limb${n > 1 ? 's' : ''} · Pose mode: move the IK controls` : 'Added a root control · tag limb bones as Arm / Leg (Bones panel) to get IK controls', 5000);
  }

  removeRigControls() {
    const o = this.armObj;
    if (!o || !o.armature!.bones.some((b) => b.gen)) { this.status('No generated controls'); return; }
    this.record('Remove controls');
    rigT.removeControls(o.mesh, o.armature!);
    this.changed();
  }

  limbs(): rigT.Limb[] { const o = this.armObj; return o ? rigT.findLimbs(o.armature!) : []; }

  /** IK / FK switch with snapping; with auto-key, keys the affected bones. */
  setLimbIK(limb: rigT.Limb, on: boolean) {
    const o = this.armObj;
    if (!o) return;
    this.confirmModal();
    this.record(on ? 'Switch to IK' : 'Switch to FK');
    rigT.setLimbIK(o.mesh, o.armature!, limb, on);
    if (this.autoKey) this.keyBones(o, [limb.upper, limb.lower, limb.end, limb.target, limb.pole].filter((i) => i >= 0));
    o.mesh.touch();
    this.changed();
  }

  setBoneRigType(o: SceneObject, i: number, t: rig.RigType | null) {
    this.setBoneProp(o, i, 'Rig type', (b) => { if (t) b.rigType = t; else delete b.rigType; });
  }

  setMirrorPose(on: boolean) {
    const o = this.armObj;
    if (!o) return;
    o.armature!.mirrorPose = on;
    this.emit('mode');
    this.status(on ? 'Mirror posing on: posing a .L bone poses its .R partner' : 'Mirror posing off');
  }

  /** Select the .L/.R partners of the selected bones (adds them with `extend`). */
  selectMirrorBones(extend = false) {
    const o = this.armObj;
    if (!o) return;
    const arm = o.armature!;
    const m = arm.selected.map((i) => rig.mirrorBone(arm, i)).filter((i) => i >= 0);
    arm.selected = extend ? [...new Set([...arm.selected, ...m])] : [...new Set(m)];
    arm.active = rig.mirrorBone(arm, arm.active) >= 0 ? rig.mirrorBone(arm, arm.active) : arm.selected[0] ?? -1;
    this.changed();
  }

  private poseClipboard: Map<string, rig.PoseXf> | null = null;

  copyPose() {
    const o = this.armObj;
    if (!o) return;
    const arm = o.armature!;
    const ids = arm.selected.length ? arm.selected : arm.bones.map((_, i) => i);
    this.poseClipboard = new Map(ids.map((i) => [arm.bones[i].name, rig.clonePose(arm.bones[i].pose)]));
    this.status(`Copied the pose of ${ids.length} bone${ids.length > 1 ? 's' : ''}`);
    this.emit('mode');
  }

  /** Paste onto bones of the same name; flipped pastes onto the mirrored partners. */
  pastePose(flipped = false) {
    const o = this.armObj;
    if (!o || !this.poseClipboard) { this.status('Copy a pose first'); return; }
    const arm = o.armature!;
    this.confirmModal();
    this.record(flipped ? 'Paste Flipped Pose' : 'Paste Pose');
    const touched: number[] = [];
    for (const [name, pose] of this.poseClipboard) {
      const target = flipped ? rig.flipName(name) : name;
      const i = arm.bones.findIndex((b) => b.name === target);
      if (i < 0) continue;
      arm.bones[i].pose = flipped ? rig.flipPose(pose) : rig.clonePose(pose);
      touched.push(i);
    }
    if (this.autoKey && touched.length) this.keyBones(o, touched);
    o.mesh.touch();
    this.changed();
    this.status(`Pasted ${touched.length} bone${touched.length === 1 ? '' : 's'}${flipped ? ' (flipped)' : ''}`);
  }

  /** Make a ready-made action (walk, idle…) and play it. */
  applyAnimPreset(id: PresetId) {
    const o = this.animArm;
    if (!o) { this.status('Select an armature'); return; }
    if (this.playing) this.togglePlay();
    this.confirmModal();
    this.record('Add animation preset');
    const arm = o.armature!;
    for (const b of arm.bones) b.pose = rig.identityPose();
    const act = makePreset(o.mesh, arm, id);
    const names = new Set(arm.actions.map((a) => a.name));
    let name = act.name;
    for (let k = 2; names.has(name); k++) name = `${act.name} ${k}`;
    act.name = name;
    arm.actions.push(act);
    arm.activeAction = arm.actions.length - 1;
    this.setFrame(act.start);
    this.changed();
    this.status(`${name}: ${act.end - act.start} frames · tweak any bone and key it (I) to make it yours`, 5000);
    this.togglePlay();
  }

  /** Key every bone of the rig at the current frame. */
  keyWholeRig() {
    const o = this.animArm;
    if (!o) return;
    this.confirmModal();
    this.record('Key whole rig');
    this.keyBones(o, o.armature!.bones.map((_, i) => i));
    this.changed();
    this.status(`Keyed all bones at frame ${Math.round(this.frame)}`);
  }

  /* ================================================================ animation */
  /** Armature the timeline drives: the active armature, or the one the active mesh is bound to. */
  get animArm(): SceneObject | null { return this.armObj ?? this.armatureOf(this.active); }
  get action(): rig.Action | null { const a = this.animArm?.armature; return a && a.activeAction >= 0 ? a.actions[a.activeAction] ?? null : null; }

  /** Jump to a frame: every armature takes its active action's pose. */
  setFrame(f: number, notify = true) {
    this.frame = Math.round(f * 1000) / 1000;
    for (const o of this.scene.objects) {
      const arm = o.armature;
      const act = arm && arm.activeAction >= 0 ? arm.actions[arm.activeAction] : null;
      if (!arm || !act) continue;
      rig.applyAction(arm, act, this.frame);
      o.mesh.touch();
    }
    this.redraw();
    if (notify) this.emit('frame');
  }

  togglePlay() {
    if (this.playing) { this.playing = false; this.setFrame(Math.round(this.frame)); this.emit('frame'); return; }
    this.confirmModal();
    const act = this.action;
    if (!act) { this.status('Make a keyframe first'); return; }
    this.playing = true;
    this.playStart = performance.now();
    this.playFrom = this.frame < act.start || this.frame >= act.end ? act.start : this.frame;
    const tick = () => {
      if (!this.playing) return;
      const a = this.action;
      if (!a) { this.playing = false; this.emit('frame'); return; }
      const span = Math.max(1, a.end - a.start);
      const f = this.playFrom + ((performance.now() - this.playStart) / 1000) * a.fps;
      this.setFrame(a.start + ((f - a.start) % span + span) % span, false);
      this.emit('frame');
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    this.emit('frame');
  }

  /** Create the active armature's first action on demand. */
  private ensureAction(o: SceneObject): rig.Action {
    const arm = o.armature!;
    if (arm.activeAction < 0 || !arm.actions[arm.activeAction]) {
      if (!arm.actions.length) arm.actions.push(rig.newAction('Action'));
      arm.activeAction = 0;
    }
    return arm.actions[arm.activeAction];
  }

  private keyBones(o: SceneObject, bones: number[]) {
    const act = this.ensureAction(o);
    rig.insertKeys(o.armature!, act, bones, Math.round(this.frame));
    if (this.frame > act.end) act.end = Math.round(this.frame);
    this.emit('frame');
  }

  /** Key the selected bones (all bones when none are selected) at the current frame. */
  insertKey() {
    const o = this.animArm;
    if (!o) { this.status('Select an armature'); return; }
    this.confirmModal();
    const arm = o.armature!;
    const bones = this.mode === 'pose' && arm.selected.length ? arm.selected : arm.bones.map((_, i) => i);
    this.record('Insert Keyframe');
    this.keyBones(o, bones);
    this.changed();
    this.status(`Keyed ${bones.length} bone${bones.length > 1 ? 's' : ''} at frame ${Math.round(this.frame)}`);
  }

  deleteKey() {
    const o = this.animArm, act = this.action;
    if (!o || !act) return;
    const arm = o.armature!;
    const bones = this.mode === 'pose' && arm.selected.length ? arm.selected : arm.bones.map((_, i) => i);
    this.record('Delete Keyframe');
    const n = rig.deleteKeys(arm, act, bones, Math.round(this.frame));
    if (!n) { this.history.cancelLast(); this.status('No keys on this frame'); return; }
    this.setFrame(this.frame);
    this.changed();
  }

  /** Interpolation of the keys at the current frame (selected bones, or all). */
  setKeyInterp(interp: rig.Interp) {
    const o = this.animArm, act = this.action;
    if (!o || !act) return;
    const arm = o.armature!;
    const bones = this.mode === 'pose' && arm.selected.length ? arm.selected : arm.bones.map((_, i) => i);
    this.record('Key interpolation');
    let n = 0;
    for (const i of bones) for (const k of act.tracks[arm.bones[i].name] ?? []) if (Math.abs(k.frame - Math.round(this.frame)) < 1e-6) { k.interp = interp; n++; }
    if (!n) { this.history.cancelLast(); this.status('No keys on this frame'); return; }
    this.setFrame(this.frame);
    this.changed();
  }

  /** Key frames shown on the timeline (selected bones in pose mode, else all). */
  timelineKeys(): number[] {
    const o = this.animArm, act = this.action;
    if (!o || !act) return [];
    const arm = o.armature!;
    return rig.keyFrames(arm, act, this.mode === 'pose' && arm.selected.length ? arm.selected : undefined);
  }

  jumpKey(dir: 1 | -1) {
    const ks = this.timelineKeys();
    const f = Math.round(this.frame);
    const k = dir > 0 ? ks.find((x) => x > f) : [...ks].reverse().find((x) => x < f);
    if (k !== undefined) this.setFrame(k);
  }

  private actionOp(label: string, fn: (arm: rig.Armature, o: SceneObject) => boolean | void) {
    const o = this.animArm;
    if (!o) { this.status('Select an armature'); return; }
    this.confirmModal();
    this.record(label);
    if (fn(o.armature!, o) === false) { this.history.cancelLast(); return; }
    this.setFrame(this.frame);
    this.changed();
  }

  newAction(copy = false) {
    this.actionOp(copy ? 'Duplicate Action' : 'New Action', (arm) => {
      const cur = arm.actions[arm.activeAction];
      const names = new Set(arm.actions.map((a) => a.name));
      let name = copy && cur ? `${cur.name}.copy` : 'Action';
      for (let i = 1; names.has(name); i++) name = `${copy && cur ? cur.name : 'Action'}.${String(i).padStart(3, '0')}`;
      const act = copy && cur ? { ...rig.cloneAction(cur), name } : rig.newAction(name);
      if (!copy) for (const b of arm.bones) b.pose = rig.identityPose();
      arm.actions.push(act);
      arm.activeAction = arm.actions.length - 1;
    });
  }

  setActiveAction(i: number) {
    this.actionOp('Switch Action', (arm) => {
      if (!arm.actions[i]) return false;
      arm.activeAction = i;
      for (const b of arm.bones) b.pose = rig.identityPose();
    });
  }

  renameAction(name: string) {
    name = name.trim();
    this.actionOp('Rename Action', (arm) => {
      const a = arm.actions[arm.activeAction];
      if (!a || !name || arm.actions.some((x) => x !== a && x.name === name)) return false;
      a.name = name;
    });
  }

  deleteAction() {
    this.actionOp('Delete Action', (arm) => {
      if (arm.activeAction < 0) return false;
      arm.actions.splice(arm.activeAction, 1);
      arm.activeAction = arm.actions.length ? Math.min(arm.activeAction, arm.actions.length - 1) : -1;
      for (const b of arm.bones) b.pose = rig.identityPose();
    });
  }

  setActionRange(start: number, end: number, fps?: number) {
    this.actionOp('Frame range', (arm, o) => {
      const a = arm.actions[arm.activeAction] ?? this.ensureAction(o);
      a.start = Math.round(Math.min(start, end));
      a.end = Math.max(a.start + 1, Math.round(Math.max(start, end)));
      if (fps && fps > 0) a.fps = Math.min(240, fps);
    });
  }

  /* ================================================================ weights */
  /** Group names to paint: the bound armature's deform bones, then any other existing groups. */
  weightGroups(o: SceneObject | null = this.active): string[] {
    if (!o) return [];
    const arm = this.armatureOf(o);
    const names = arm ? arm.armature!.bones.filter((b) => b.deform).map((b) => b.name) : [];
    for (const g of o.mesh.groups) if (!names.includes(g)) names.push(g);
    return names;
  }

  ensureWeightGroup(): string | null {
    const names = this.weightGroups();
    if (!this.weightGroup || !names.includes(this.weightGroup)) this.weightGroup = names[0] ?? null;
    this.vp.weightGroup = this.weightGroup;
    return this.weightGroup;
  }

  setWeightGroup(name: string) {
    this.weightGroup = name;
    this.vp.weightGroup = name;
    this.emit('mode');
    this.redraw();
  }

  private weightOp(label: string, fn: (o: SceneObject) => boolean | void) {
    const o = this.active;
    if (!o || o.armature) return;
    this.confirmModal();
    this.record(label);
    if (fn(o) === false) { this.history.cancelLast(); return; }
    o.mesh.weightsChanged();
    this.changed();
  }

  autoWeightsActive() {
    this.weightOp('Automatic Weights', (o) => {
      const a = this.armatureOf(o);
      if (!a) { this.status('Bind the mesh to an armature first'); return false; }
      autoWeights(o.mesh, a.mesh, a.armature!, meshToArmature(o, a));
      this.status('Automatic weights computed');
    });
  }

  /** Give the Edit-mode vertex selection a weight in the active group. */
  assignSelection(weight = 1) {
    this.weightOp(weight > 0 ? 'Assign Weights' : 'Remove Weights', (o) => {
      const g = this.ensureWeightGroup();
      const m = o.mesh;
      if (!g) { this.status('No vertex group'); return false; }
      if (!m.selV.size) { this.status('Select vertices in Edit mode first'); return false; }
      const gi = m.groupIndex(g, true);
      for (const v of m.selV) m.setWeight(v, gi, weight);
      this.status(`${weight > 0 ? 'Assigned' : 'Removed'} ${m.selV.size} vertices ${weight > 0 ? 'to' : 'from'} ${g}`);
    });
  }

  /** Limit every vertex to 4 influences that sum to 1 (what the exported skin uses). */
  normalizeWeights() {
    this.weightOp('Normalize Weights', (o) => {
      const m = o.mesh;
      if (!m.groups.length) return false;
      for (let v = 0; v < m.verts.length; v++) m.vw[v] = topInfluences(m.weightsOf(v));
    });
  }

  mirrorWeights() {
    this.weightOp('Mirror Weights', (o) => {
      if (!o.mesh.groups.length) return false;
      mirrorWeightsX(o.mesh, ops.mirrorMap(o.mesh));
      this.status('Weights mirrored from +X to −X');
    });
  }

  clearWeightGroup() {
    this.weightOp('Clear Group', (o) => {
      const g = this.weightGroup ? o.mesh.groups.indexOf(this.weightGroup) : -1;
      if (g < 0) return false;
      for (let v = 0; v < o.mesh.verts.length; v++) if (o.mesh.vw[v]) o.mesh.vw[v] = o.mesh.vw[v].filter(([x]) => x !== g);
    });
  }

  /* ================================================================ UV actions */
  uvUnwrap() {
    const a = this.editObj;
    if (!a) return;
    let res = { charts: 0, fallback: 0, pinned: 0 };
    this.editOp('Unwrap', (m) => { res = uvOps.unwrapLSCM(m); });
    if (res.pinned) { this.status(`Unwrapped ${res.charts} island${res.charts > 1 ? 's' : ''} · ${res.pinned} kept in place by pins`, 4000); return; }
    this.status(res.fallback ? `Unwrapped ${res.charts} islands (${res.fallback} closed part${res.fallback > 1 ? 's' : ''} without seams used smart projection)` : `Unwrapped ${res.charts} island${res.charts > 1 ? 's' : ''}`, 4000);
  }
  uvSmart() { let n = 0; this.editOp('Smart UV Project', (m) => { n = uvOps.smartProject(m); }); this.status(`${n} islands`); }
  uvProject(kind: uvOps.Projection) {
    const a = this.editObj;
    if (!a) return;
    let right: V3 | undefined, up: V3 | undefined;
    if (kind === 'view') {
      const cam = this.vp.cam.camera;
      const inv = new THREE.Matrix3().setFromMatrix4(this.vp.objectMatrix(a)).invert();
      const r = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0).applyMatrix3(inv).normalize();
      const u = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1).applyMatrix3(inv).normalize();
      right = [r.x, r.y, r.z]; up = [u.x, u.y, u.z];
    }
    this.editOp(`${kind} projection`, (m) => uvOps.project(m, kind, right, up));
  }
  uvPack() { this.editOp('Pack Islands', (m) => uvOps.packExisting(m)); }
  uvSeamsFromIslands() { this.editOp('Seams from Islands', (m) => uvOps.seamsFromIslands(m)); }

  /* ================================================================ keyboard */
  private onKey(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) {
      if (e.key === 'Enter' || e.key === 'Escape') (t as HTMLInputElement).blur();
      return;
    }
    const k = e.key.toLowerCase();
    const ctrl = e.ctrlKey || e.metaKey;
    if (e.key === 'Control') this.keyInvert = true;
    if (ctrl && k === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (ctrl && k === 'y') { e.preventDefault(); this.redo(); return; }
    if (this.draft && !this.modal) {
      if (e.key === 'Escape') { this.cancelDraft(); return; }
      if (e.key === 'Enter') { this.closeDraft(); return; }
      if (e.key === 'Backspace') { this.undoDraftPoint(); return; }
    }
    if (this.sketch && this.shapeTool && this.mode === 'object' && !this.modal && !this.draft) {
      if (e.key === 'Enter') { this.extrudeSketch(); return; }
      if (e.key === 'Backspace') { this.undoStroke(); return; }
    }
    if (this.shapeTool && !this.modal && e.key === 'Escape') { this.setShapeTool(false); return; }
    if (this.modal) {
      if (e.key === 'Escape') { this.cancelModal(); return; }
      if (e.key === 'Enter') { this.confirmModal(); return; }
      if (this.modal.kind === 'transform' && (k === 'x' || k === 'y' || k === 'z')) { this.setModalAxis(k as Axis); return; }
      if (this.modal.kind === 'transform' && (e.key === '[' || e.key === 'PageDown')) { this.scalePropRadius(1 / 1.15); return; }
      if (this.modal.kind === 'transform' && (e.key === ']' || e.key === 'PageUp')) { this.scalePropRadius(1.15); return; }
      if (this.modal.kind === 'transform' && (k === 'g' || k === 'r' || k === 's')) {
        const kind: TKind = k === 'g' ? 'move' : k === 'r' ? 'rotate' : 'scale';
        if (this.modal.session.kind !== kind) {
          // switch transform kind
          const m = this.modal; this.modal = null; m.session.cancel(); this.history.cancelLast();
          this.startTransform(kind, 'key');
        }
        return;
      }
      return;
    }
    if (e.key === 'Tab') { e.preventDefault(); if (this.mode === 'object' || this.mode === 'edit') this.toggleEdit(); else this.setMode('object'); return; }
    if (this.mode === 'paint' && !ctrl) {
      const pt = this.painter;
      if (k === 'x') { pt.swapColors(); return; }
      if (k === '[' || k === ']') { const o = pt.opts; o.size = Math.max(1, Math.min(512, k === '[' ? (o.size > 4 ? o.size / 1.2 : o.size - 1) : (o.size >= 4 ? o.size * 1.2 : o.size + 1))); o.size = o.size < 8 ? Math.round(o.size) : Math.round(o.size * 10) / 10; pt.saveSettings(); this.emit('paint'); this.vp.requestRender(); this.paintRedraw(); return; }
      const t = PAINT_TOOLS.find((x) => x.key?.toLowerCase() === k);
      if (t) { pt.setTool(t.tool); return; }
      if (e.key === 'Escape') { const d = pt.doc(); if (d?.selection) { d.selection = null; this.paintRedraw(); } return; }
      if (k === 'f' || e.key === '.') return this.frameSelected();
      return;
    }
    if (e.key === 'Escape') return;
    if (e.key === 'Delete' || (k === 'x' && !ctrl)) { if (this.mode === 'object') this.deleteObjects(); else if (this.editObj?.armature) this.deleteBonesOp(); else if (this.isEditLike) this.deleteElements(); return; }
    if (this.mode === 'pose') {
      if (ctrl && k === 'c') { e.preventDefault(); return this.copyPose(); }
      if (ctrl && k === 'v') { e.preventDefault(); return this.pastePose(e.shiftKey); }
      if (k === 'm' && e.shiftKey && !ctrl) return this.selectMirrorBones(true);
      if (k === 'k' && e.shiftKey && !ctrl) return this.keyWholeRig();
      if (k === 'r' && e.altKey) return this.clearPose();
      if (k === 'i' && e.altKey) return this.deleteKey();
      if (k === 'i' && !ctrl) return this.insertKey();
    }
    if ((this.mode === 'pose' || this.mode === 'object') && this.animArm) {
      if (e.key === ' ') { e.preventDefault(); return this.togglePlay(); }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); return this.setFrame(Math.round(this.frame) + (e.key === 'ArrowRight' ? 1 : -1)); }
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); return this.jumpKey(e.key === 'ArrowUp' ? 1 : -1); }
    }
    if (this.isEditLike && this.editObj?.armature) {
      if (k === '1') return this.setSelectMode('vert');
      if (k === '2') return this.setSelectMode('edge');
      if (k === 'e') return this.extrudeBone('key');
      if (k === 'l') return this.selectLinked();
      if (k === 'g' || k === 'r' || k === 's' || k === 'a' || k === 'i' || e.key === 'Tab' || e.code.startsWith('Numpad') || k === '.' || k === 'home') { /* handled below */ } else return;
    }
    if (k === 'g') return void this.startTransform('move', 'key');
    if (k === 'r' && !ctrl && !(this.isEditLike && e.shiftKey)) return void this.startTransform('rotate', 'key');
    if (k === 's' && e.altKey && this.mode === 'edit') return this.shrinkFatten();
    if (k === 's' && !ctrl) return void this.startTransform('scale', 'key');
    if (k === 'a' && e.altKey) return this.selectNone();
    if (k === 'a' && !ctrl) return this.selectAll();
    if (k === 'i' && ctrl) return this.selectInvert();
    if (k === 'd' && e.shiftKey) { if (this.mode === 'object') this.duplicateObjects(); else this.duplicateElements(); return; }
    if (k === 'j' && ctrl && this.mode === 'object') return this.joinObjects();
    if (e.key === '.' || k === 'f' && this.mode === 'object') return this.frameSelected();
    if (k === 'home') return this.frameAll();
    if (e.code === 'Numpad1') return this.setView(ctrl ? 'back' : 'front');
    if (e.code === 'Numpad3') return this.setView(ctrl ? 'left' : 'right');
    if (e.code === 'Numpad7') return this.setView(ctrl ? 'bottom' : 'top');
    if (e.code === 'Numpad5') return this.toggleOrtho();
    if (this.isEditLike) {
      if (k === '1') return this.setSelectMode('vert');
      if (k === '2') return this.setSelectMode('edge');
      if (k === '3') return this.setSelectMode('face');
      if (k === 'e') return this.extrude('key');
      if (k === 'i') return this.inset();
      if (k === 'r' && ctrl) { e.preventDefault(); return this.setTool(this.tool === 'loopcut' ? 'select' : 'loopcut'); }
      if (k === 'b' && ctrl) { e.preventDefault(); return this.bevel(e.shiftKey ? true : undefined); }
      if (k === 'k') return this.setTool(this.tool === 'knife' ? 'select' : 'knife');
      if (k === 'o') { const pr = this.settings.proportional; pr.enabled = !pr.enabled; this.emit('mode'); this.status(`Proportional editing ${pr.enabled ? 'on' : 'off'}`); return; }
      if (k === 'm') return this.merge();
      if (k === 'f') return this.fill();
      if (k === 'j') return this.connect();
      if (k === 'l') return this.selectLinked();
      if (k === 'u') return this.uvUnwrap();
      if (k === 'n' && e.shiftKey) return this.recalcNormals();
      if (k === 'p') return this.separate();
      if (k === 'v') return this.splitSel();
      if (k === 't' && ctrl) return this.triangulate();
    }
    if (this.mode === 'sculpt') {
      if (k === '[') { this.brush.radius = Math.max(5, this.brush.radius / 1.15); this.emit('mode'); this.vp.requestRender(); }
      if (k === ']') { this.brush.radius = Math.min(400, this.brush.radius * 1.15); this.emit('mode'); this.vp.requestRender(); }
    }
  }
}

const round = (x: number) => Math.round(x * 1000) / 1000;
/** 1, 2 or 5 × a power of ten, at or below x. */
function niceStep(x: number) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(x, 1e-6))));
  const m = x / p;
  return (m >= 5 ? 5 : m >= 2 ? 2 : 1) * p;
}
/** The world axis (with sign) closest to `d`, if their cosine exceeds `minCos`. */
function snapAxis(d: THREE.Vector3, minCos: number): THREE.Vector3 | null {
  const a = [Math.abs(d.x), Math.abs(d.y), Math.abs(d.z)];
  const i = a.indexOf(Math.max(...a));
  if (a[i] < minCos * d.length()) return null;
  const r = new THREE.Vector3();
  r.setComponent(i, Math.sign(d.getComponent(i)));
  return r;
}

function pointInPoly(x: number, y: number, poly: number[][]) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** Parameter t∈[0,1] on segment AB closest to the ray (o + s·d). */
function closestOnSegment(o: THREE.Vector3, d: THREE.Vector3, A: THREE.Vector3, B: THREE.Vector3): number {
  const u = B.clone().sub(A);
  const w0 = A.clone().sub(o);
  const a = u.dot(u), b = u.dot(d), c = d.dot(d), dd = u.dot(w0), e = d.dot(w0);
  const den = a * c - b * b;
  if (Math.abs(den) < 1e-12) return 0.5;
  const t = (b * e - c * dd) / den;
  return Math.max(0, Math.min(1, t));
}

/** Two meshes side by side in one (no welding). */
function joinMeshes(a: Mesh, b: Mesh): Mesh {
  const m = a.clone();
  const off = m.verts.length;
  if (b.groups.length) {
    const gmap = b.groups.map((g) => m.groupIndex(g, true));
    while (m.vw.length < off) m.vw.push([]);
    for (let i = 0; i < b.verts.length; i++) m.vw[off + i] = b.weightsOf(i).map(([g, w]) => [gmap[g], w]);
  }
  for (const p of b.verts) m.verts.push([p[0], p[1], p[2]]);
  for (const f of b.faces) m.faces.push({ v: f.v.map((x) => x + off), uv: f.uv.map((u) => [u[0], u[1]]) });
  m.changed();
  return m;
}

/** Split a mesh into its connected parts (faces sharing vertices). */
function meshParts(src: Mesh): Mesh[] {
  const parent = src.verts.map((_, i) => i);
  const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  for (const f of src.faces) for (let i = 1; i < f.v.length; i++) { const a = find(f.v[0]), b = find(f.v[i]); if (a !== b) parent[a] = b; }
  for (const [a, b] of src.looseEdges) { const x = find(a), y = find(b); if (x !== y) parent[x] = y; }
  const comp = new Map<number, number[]>();
  src.faces.forEach((f, i) => { const r = find(f.v[0]); (comp.get(r) ?? comp.set(r, []).get(r)!).push(i); });
  if (comp.size < 2) return [src];
  return [...comp.values()].map((fs) => {
    const m = src.clone();
    const keep = new Set(fs);
    m.faces = m.faces.filter((_, i) => keep.has(i));
    m.looseEdges = [];
    m.clearSelection();
    m.changed();
    m.cleanup();
    return m;
  });
}
