import * as THREE from 'three';
import { Viewport } from '../render/viewport';
import { SceneObject } from '../core/scene';
import { V3 } from '../core/vec';
import { PoseXf, Quat, clonePose, evalArmature, isAncestor, isConnected, parentBase, mirrorBone, flipPose } from '../core/armature';

export type TKind = 'move' | 'rotate' | 'scale';
export type Axis = 'x' | 'y' | 'z' | 'n' | null; // 'n' = custom (e.g. normal)

export interface VertTarget {
  kind: 'verts';
  obj: SceneObject;
  verts: number[];
  orig: V3[];
  /** mirror partner for each mesh vertex (-1 none), used with X symmetry */
  mirror: Int32Array | null;
  /** proportional editing: unselected verts with their world distance to the selection */
  prop?: PropInfo;
}

export type Falloff = 'smooth' | 'sphere' | 'linear' | 'sharp' | 'constant';
export interface PropInfo {
  verts: number[];
  orig: V3[];
  dist: Float64Array;
  weights: Float64Array;
  radius: number;
  falloff: Falloff;
  /** distances were only computed up to this radius */
  maxRadius: number;
}

export function falloffWeight(kind: Falloff, x: number): number {
  if (x >= 1) return 0;
  switch (kind) {
    case 'constant': return 1;
    case 'linear': return 1 - x;
    case 'sharp': return (1 - x) * (1 - x);
    case 'sphere': return Math.sqrt(1 - x * x);
    default: { const t = 1 - x; return t * t * (3 - 2 * t); }
  }
}

export function setPropRadius(p: PropInfo, radius: number) {
  p.radius = Math.max(1e-4, radius);
  for (let i = 0; i < p.verts.length; i++) p.weights[i] = falloffWeight(p.falloff, p.dist[i] / p.radius);
}
export interface ObjTarget {
  kind: 'objects';
  objs: SceneObject[];
  orig: { pos: V3; rot: V3; scale: V3 }[];
}
/** Pose-mode bones of an armature object. */
export interface BoneTarget {
  kind: 'bones';
  obj: SceneObject;
  bones: number[];
  orig: PoseXf[];
  /** mirror posing: [source, partner, partner's original pose] */
  mirror?: [number, number, PoseXf][];
}
export type TTarget = VertTarget | ObjTarget | BoneTarget;

const AXES: Record<'x' | 'y' | 'z', THREE.Vector3> = {
  x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1),
};

export interface Snap { enabled: boolean; move: number; rotate: number; scale: number }

/**
 * Interactive transform. Values accumulate over several drags (touch-friendly);
 * `apply()` always recomputes from the original state, so cancel is exact.
 */
export class TransformSession {
  axis: Axis;
  customAxis: THREE.Vector3 | null;
  pivot: THREE.Vector3;
  /** accumulated from finished drags */
  private accMove = new THREE.Vector3();
  private accAngle = 0;
  private accScale = 1;
  /** current total */
  move = new THREE.Vector3();
  angle = 0;
  factor = 1;
  private dragStart: { x: number; y: number } | null = null;
  private lastAngle = 0;
  private angleUnwrap = 0;
  numeric: number | null = null;
  onChange: () => void = () => {};

  constructor(
    public kind: TKind,
    public target: TTarget,
    private vp: Viewport,
    public snap: Snap,
    opts: { axis?: Axis; customAxis?: V3 | null; pivot?: THREE.Vector3 } = {},
  ) {
    this.axis = opts.axis ?? null;
    this.customAxis = opts.customAxis ? new THREE.Vector3(...opts.customAxis).normalize() : null;
    this.pivot = opts.pivot?.clone() ?? this.computePivot();
  }

  computePivot(): THREE.Vector3 {
    const t = this.target;
    const c = new THREE.Vector3();
    if (t.kind === 'verts') {
      if (!t.verts.length) return c;
      const m = this.vp.objectMatrix(t.obj);
      const box = new THREE.Box3();
      for (const p of t.orig) box.expandByPoint(new THREE.Vector3(...p).applyMatrix4(m));
      return box.getCenter(c);
    }
    if (t.kind === 'bones') {
      const ev = evalArmature(t.obj.mesh, t.obj.armature!);
      const W = this.vp.objectMatrix(t.obj);
      for (const b of t.bones) c.add(new THREE.Vector3().setFromMatrixPosition(ev.posed[b]).applyMatrix4(W));
      return c.divideScalar(Math.max(1, t.bones.length));
    }
    for (const o of t.orig) c.add(new THREE.Vector3(...o.pos));
    return c.divideScalar(Math.max(1, t.orig.length));
  }

  axisVector(): THREE.Vector3 | null {
    if (this.axis === 'n') return this.customAxis;
    if (this.axis) return AXES[this.axis].clone();
    return null;
  }

  setAxis(a: Axis) {
    // keep accumulated motion projected on the new axis
    this.axis = this.axis === a ? null : a;
    const av = this.axisVector();
    if (av && this.kind === 'move') { this.accMove = av.clone().multiplyScalar(this.accMove.dot(av)); }
    this.move.copy(this.accMove); this.angle = this.accAngle; this.factor = this.accScale;
    this.apply();
  }

  beginDrag(x: number, y: number) {
    this.dragStart = { x, y };
    const ps = this.vp.project(this.pivot);
    this.lastAngle = Math.atan2(y - ps.y, x - ps.x);
    this.angleUnwrap = 0;
    this.numeric = null;
  }

  drag(x: number, y: number) {
    if (!this.dragStart) this.beginDrag(x, y);
    const s = this.dragStart!;
    const dx = x - s.x, dy = y - s.y;
    const ps = this.vp.project(this.pivot);
    if (this.kind === 'move') {
      const av = this.axisVector();
      let d: THREE.Vector3;
      if (av) {
        const k = this.vp.cam.worldPerPixel(this.vp.height) * 60;
        const s1 = this.vp.project(this.pivot.clone().addScaledVector(av, k));
        const sx = s1.x - ps.x, sy = s1.y - ps.y;
        const sl = Math.hypot(sx, sy);
        let amount: number;
        if (sl < 8) amount = -dy * this.vp.cam.worldPerPixel(this.vp.height);
        else amount = ((dx * sx + dy * sy) / sl) / (sl / k);
        if (this.snap.enabled) amount = Math.round(amount / this.snap.move) * this.snap.move;
        d = av.clone().multiplyScalar(amount);
      } else {
        d = this.screenDeltaToWorld(ps, dx, dy);
        if (this.snap.enabled) d.set(snapTo(d.x, this.snap.move), snapTo(d.y, this.snap.move), snapTo(d.z, this.snap.move));
      }
      this.move.copy(this.accMove).add(d);
    } else if (this.kind === 'rotate') {
      const r0 = Math.hypot(s.x - ps.x, s.y - ps.y);
      let a: number;
      if (r0 < 36) a = dx * 0.01;
      else {
        const cur = Math.atan2(y - ps.y, x - ps.x);
        let delta = cur - this.lastAngle;
        if (delta > Math.PI) delta -= Math.PI * 2;
        if (delta < -Math.PI) delta += Math.PI * 2;
        this.angleUnwrap += delta;
        this.lastAngle = cur;
        a = this.angleUnwrap;
      }
      let total = this.accAngle + a;
      if (this.snap.enabled) total = Math.round(total / ((this.snap.rotate * Math.PI) / 180)) * ((this.snap.rotate * Math.PI) / 180);
      this.angle = total;
    } else {
      const r0 = Math.hypot(s.x - ps.x, s.y - ps.y);
      let f: number;
      if (r0 < 36) f = Math.exp(dx * 0.01);
      else f = Math.hypot(x - ps.x, y - ps.y) / r0;
      let total = this.accScale * f;
      if (this.snap.enabled) total = Math.round(total / this.snap.scale) * this.snap.scale || this.snap.scale;
      this.factor = total;
    }
    this.apply();
  }

  endDrag() {
    this.accMove.copy(this.move);
    this.accAngle = this.angle;
    this.accScale = this.factor;
    this.dragStart = null;
  }

  /** Numeric entry: move distance along axis (X if none), degrees, or factor. */
  setNumeric(v: number) {
    this.numeric = v;
    if (this.kind === 'move') { const av = this.axisVector() ?? AXES.x.clone(); this.move.copy(av.multiplyScalar(v)); }
    else if (this.kind === 'rotate') this.angle = (v * Math.PI) / 180;
    else this.factor = v;
    this.endDrag();
    this.apply();
  }

  private screenDeltaToWorld(ps: { x: number; y: number; z: number }, dx: number, dy: number) {
    const cam = this.vp.cam.camera;
    const a = new THREE.Vector3((ps.x / this.vp.width) * 2 - 1, -(ps.y / this.vp.height) * 2 + 1, ps.z).unproject(cam);
    const b = new THREE.Vector3(((ps.x + dx) / this.vp.width) * 2 - 1, -((ps.y + dy) / this.vp.height) * 2 + 1, ps.z).unproject(cam);
    return b.sub(a);
  }

  /** Rotation axis in world space. */
  private rotAxis(): THREE.Vector3 {
    const cam = this.vp.cam.camera;
    const toCam = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 2).normalize();
    const av = this.axisVector();
    if (!av) return toCam.negate();
    return av.clone().multiplyScalar(av.dot(toCam) >= 0 ? -1 : 1);
  }

  /** World-space transform matrix for the current values (about pivot). */
  matrix(): THREE.Matrix4 {
    const P = new THREE.Matrix4().makeTranslation(this.pivot.x, this.pivot.y, this.pivot.z);
    const Pi = new THREE.Matrix4().makeTranslation(-this.pivot.x, -this.pivot.y, -this.pivot.z);
    let M = new THREE.Matrix4();
    if (this.kind === 'move') M.makeTranslation(this.move.x, this.move.y, this.move.z);
    else if (this.kind === 'rotate') M = P.clone().multiply(new THREE.Matrix4().makeRotationAxis(this.rotAxis(), this.angle)).multiply(Pi);
    else {
      const av = this.axisVector();
      let S: THREE.Matrix4;
      if (!av) S = new THREE.Matrix4().makeScale(this.factor, this.factor, this.factor);
      else {
        // scale along arbitrary axis: I + (f-1) a a^T
        const f = this.factor - 1;
        S = new THREE.Matrix4().set(
          1 + f * av.x * av.x, f * av.x * av.y, f * av.x * av.z, 0,
          f * av.y * av.x, 1 + f * av.y * av.y, f * av.y * av.z, 0,
          f * av.z * av.x, f * av.z * av.y, 1 + f * av.z * av.z, 0,
          0, 0, 0, 1,
        );
      }
      M = P.clone().multiply(S).multiply(Pi);
    }
    return M;
  }

  apply() {
    const M = this.matrix();
    const t = this.target;
    if (t.kind === 'verts') {
      const W = this.vp.objectMatrix(t.obj);
      const Wi = W.clone().invert();
      const L = Wi.clone().multiply(M).multiply(W); // local-space transform
      const mesh = t.obj.mesh;
      const moved = new Set(t.verts);
      const v = new THREE.Vector3();
      t.verts.forEach((vi, i) => {
        const o = t.orig[i];
        v.set(o[0], o[1], o[2]).applyMatrix4(L);
        if (t.mirror && Math.abs(o[0]) < 1e-4 && t.mirror[vi] === vi) v.x = 0;
        mesh.verts[vi] = [v.x, v.y, v.z];
      });
      const touched: number[] = t.verts.slice();
      if (t.prop) {
        const pr = t.prop;
        for (let i = 0; i < pr.verts.length; i++) {
          const vi = pr.verts[i], o = pr.orig[i], w = pr.weights[i];
          if (w <= 0) { mesh.verts[vi] = [o[0], o[1], o[2]]; continue; }
          v.set(o[0], o[1], o[2]).applyMatrix4(L);
          mesh.verts[vi] = [o[0] + (v.x - o[0]) * w, o[1] + (v.y - o[1]) * w, o[2] + (v.z - o[2]) * w];
          moved.add(vi);
          touched.push(vi);
        }
      }
      if (t.mirror) {
        for (const vi of touched) {
          const p = t.mirror[vi];
          if (p >= 0 && p !== vi && !moved.has(p)) { const q = mesh.verts[vi]; mesh.verts[p] = [-q[0], q[1], q[2]]; }
        }
      }
      mesh.touch();
    } else if (t.kind === 'bones') {
      this.applyBones(t, M);
    } else {
      t.objs.forEach((o, i) => {
        const orig = t.orig[i];
        const m = new THREE.Matrix4().compose(new THREE.Vector3(...orig.pos), new THREE.Quaternion().setFromEuler(new THREE.Euler(...orig.rot, 'XYZ')), new THREE.Vector3(...orig.scale));
        let res: THREE.Matrix4;
        if (this.kind === 'scale') {
          // keep object scale on its local axes: scale position about pivot & local scale by factor
          const av = this.axisVector();
          const pos = new THREE.Vector3(...orig.pos).applyMatrix4(M);
          const sc = new THREE.Vector3(...orig.scale);
          if (!av) sc.multiplyScalar(this.factor);
          else {
            // find the local axis most aligned with the world axis
            const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(...orig.rot, 'XYZ'));
            const loc = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)].map((a) => Math.abs(a.applyQuaternion(q).dot(av)));
            const k = loc.indexOf(Math.max(...loc));
            sc.setComponent(k, sc.getComponent(k) * this.factor);
          }
          o.position = [pos.x, pos.y, pos.z];
          o.scale = [sc.x, sc.y, sc.z];
          o.rotation = [...orig.rot] as V3;
          return;
        }
        res = M.clone().multiply(m);
        const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
        res.decompose(p, q, s);
        const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
        o.position = [p.x, p.y, p.z];
        o.rotation = [e.x, e.y, e.z];
        o.scale = [...orig.scale] as V3;
      });
    }
    this.onChange();
  }

  /**
   * Pose bones: rotation & scale act about each bone's own head (so chains bend
   * at their joints), moves translate bones that aren't connected to a parent.
   */
  private applyBones(t: BoneTarget, M: THREE.Matrix4) {
    const arm = t.obj.armature!;
    t.bones.forEach((b, i) => { arm.bones[b].pose = clonePose(t.orig[i]); });
    const set = new Set(t.bones);
    const top = t.bones.filter((b) => !t.bones.some((o) => o !== b && set.has(o) && isAncestor(arm, o, b)));
    const ev = evalArmature(t.obj.mesh, arm);
    const restInv = ev.rest.map((m) => m.clone().invert());
    const W = this.vp.objectMatrix(t.obj);
    const L = W.clone().invert().multiply(M).multiply(W); // armature-space transform
    const lin = new THREE.Matrix4().extractRotation(L);
    if (this.kind === 'scale') lin.copy(L).setPosition(0, 0, 0);
    for (const b of top) {
      const P = ev.posed[b];
      let Pn: THREE.Matrix4;
      if (this.kind === 'move') {
        if (isConnected(arm, b)) continue;
        Pn = L.clone().multiply(P);
      } else {
        const h = new THREE.Vector3().setFromMatrixPosition(P);
        Pn = new THREE.Matrix4().makeTranslation(h.x, h.y, h.z).multiply(lin).multiply(new THREE.Matrix4().makeTranslation(-h.x, -h.y, -h.z)).multiply(P);
      }
      const base = parentBase(arm, b, ev.rest, restInv, ev.posed);
      const local = base.invert().multiply(Pn);
      const pos = new THREE.Vector3(), q = new THREE.Quaternion(), sc = new THREE.Vector3();
      local.decompose(pos, q, sc);
      const o = t.orig[t.bones.indexOf(b)];
      const pose = arm.bones[b].pose;
      if (this.kind === 'rotate') { pose.rot = [q.x, q.y, q.z, q.w] as Quat; pose.loc = isConnected(arm, b) ? [...o.loc] as V3 : [pos.x, pos.y, pos.z]; }
      else if (this.kind === 'scale') { pose.scale = [sc.x, sc.y, sc.z]; }
      else pose.loc = [pos.x, pos.y, pos.z];
    }
    for (const [src, partner] of t.mirror ?? []) arm.bones[partner].pose = flipPose(arm.bones[src].pose);
    t.obj.mesh.touch();
  }

  /** Restore original state. */
  cancel() {
    const t = this.target;
    if (t.kind === 'bones') {
      t.bones.forEach((b, i) => { t.obj.armature!.bones[b].pose = clonePose(t.orig[i]); });
      for (const [, partner, orig] of t.mirror ?? []) t.obj.armature!.bones[partner].pose = clonePose(orig);
      t.obj.mesh.touch();
      this.onChange();
      return;
    }
    if (t.kind === 'verts') {
      const mesh = t.obj.mesh;
      t.verts.forEach((vi, i) => { mesh.verts[vi] = [...t.orig[i]] as V3; });
      if (t.prop) t.prop.verts.forEach((vi, i) => { mesh.verts[vi] = [...t.prop!.orig[i]] as V3; });
      if (t.mirror) {
        const sel = new Set(t.verts);
        const all: [number, V3][] = t.verts.map((vi, i) => [vi, t.orig[i]]);
        if (t.prop) t.prop.verts.forEach((vi, i) => all.push([vi, t.prop!.orig[i]]));
        const inAll = new Set(all.map(([vi]) => vi));
        for (const [vi, q] of all) {
          const p = t.mirror[vi];
          if (p >= 0 && p !== vi && !inAll.has(p) && !sel.has(p)) mesh.verts[p] = [-q[0], q[1], q[2]];
        }
      }
      mesh.touch();
    } else {
      t.objs.forEach((o, i) => { o.position = [...t.orig[i].pos] as V3; o.rotation = [...t.orig[i].rot] as V3; o.scale = [...t.orig[i].scale] as V3; });
    }
    this.onChange();
  }

  describe(): string {
    const ax = this.axis ? (this.axis === 'n' ? ' along normal' : ` on ${this.axis.toUpperCase()}`) : '';
    if (this.kind === 'move') {
      const av = this.axisVector();
      if (av) return `Move${ax}: ${this.move.dot(av).toFixed(3)}`;
      return `Move: ${this.move.x.toFixed(2)}, ${this.move.y.toFixed(2)}, ${this.move.z.toFixed(2)}`;
    }
    if (this.kind === 'rotate') return `Rotate${ax}: ${((this.angle * 180) / Math.PI).toFixed(1)}°`;
    return `Scale${ax}: ${this.factor.toFixed(3)}`;
  }
}

const snapTo = (x: number, s: number) => Math.round(x / s) * s;

export function vertTarget(obj: SceneObject, verts: number[], mirror: Int32Array | null): VertTarget {
  return { kind: 'verts', obj, verts, orig: verts.map((v) => [...obj.mesh.verts[v]] as V3), mirror };
}

/**
 * Proportional editing data: world-space distance from every unselected
 * vertex to the nearest selected vertex (uniform grid for speed).
 */
export function buildProp(obj: SceneObject, selected: number[], world: THREE.Matrix4, radius: number, falloff: Falloff, maxRadius: number): PropInfo {
  const m = obj.mesh;
  const sel = new Set(selected);
  const W = m.verts.map((p) => new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(world));
  const cell = Math.max(maxRadius / 2, 1e-4);
  const grid = new Map<number, number[]>();
  // numeric spatial hash; collisions only add candidates (distances are exact)
  const key = (x: number, y: number, z: number) => ((x * 73856093) ^ (y * 19349663) ^ (z * 83492791)) | 0;
  for (const v of selected) { const p = W[v]; const k = key(Math.floor(p.x / cell), Math.floor(p.y / cell), Math.floor(p.z / cell)); (grid.get(k) ?? grid.set(k, []).get(k)!).push(v); }
  const reach = Math.ceil(maxRadius / cell);
  const verts: number[] = [], dist: number[] = [];
  for (let v = 0; v < W.length; v++) {
    if (sel.has(v)) continue;
    const p = W[v];
    const cx = Math.floor(p.x / cell), cy = Math.floor(p.y / cell), cz = Math.floor(p.z / cell);
    let best = Infinity;
    for (let dx = -reach; dx <= reach; dx++) for (let dy = -reach; dy <= reach; dy++) for (let dz = -reach; dz <= reach; dz++) {
      const l = grid.get(key(cx + dx, cy + dy, cz + dz));
      if (!l) continue;
      for (const s of l) { const d = p.distanceTo(W[s]); if (d < best) best = d; }
    }
    if (best <= maxRadius) { verts.push(v); dist.push(best); }
  }
  const info: PropInfo = { verts, orig: verts.map((v) => [...m.verts[v]] as V3), dist: Float64Array.from(dist), weights: new Float64Array(verts.length), radius, falloff, maxRadius };
  setPropRadius(info, radius);
  return info;
}

export function objTarget(objs: SceneObject[]): ObjTarget {
  return { kind: 'objects', objs, orig: objs.map((o) => ({ pos: [...o.position] as V3, rot: [...o.rotation] as V3, scale: [...o.scale] as V3 })) };
}

export function boneTarget(obj: SceneObject, bones: number[]): BoneTarget {
  const arm = obj.armature!;
  const t: BoneTarget = { kind: 'bones', obj, bones, orig: bones.map((b) => clonePose(arm.bones[b].pose)) };
  if (arm.mirrorPose) {
    const set = new Set(bones);
    t.mirror = [];
    for (const b of bones) {
      const p = mirrorBone(arm, b);
      if (p >= 0 && p !== b && !set.has(p)) t.mirror.push([b, p, clonePose(arm.bones[p].pose)]);
    }
  }
  return t;
}

/** Bones a bone transform changed (selection plus mirrored partners). */
export function boneTargetBones(t: BoneTarget): number[] {
  return [...t.bones, ...(t.mirror ?? []).map(([, p]) => p)];
}
