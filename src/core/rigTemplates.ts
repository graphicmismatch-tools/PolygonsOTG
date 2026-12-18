import * as THREE from 'three';
import { Mesh } from './mesh';
import { V3 } from './vec';
import {
  Armature, RigType, BoneShape, newArmature, identityPose, syncJointMesh, flipName, evalArmature,
  parentBase, boneLength, clonePose, deleteBones,
} from './armature';

/* ======================================================================
 * Premade rigs ("metarigs") in the spirit of Blender's Rigify:
 *  1. a template builds the deform skeleton, fitted to a mesh's proportions;
 *  2. "Generate controls" adds a root, IK hand / foot controls with pole
 *     targets and makes hands / feet follow their controls;
 *  3. each limb can be switched between IK and FK without the pose jumping.
 *
 * Conventions: characters stand on y = 0 and face +Z; their left side is
 * +X and named ".L".
 * ==================================================================== */

export type TemplateId = 'human' | 'quadruped' | 'bird' | 'snake' | 'tentacle' | 'prop';

export interface TemplateInfo { id: TemplateId; label: string; hint: string; }

export const RIG_TEMPLATES: TemplateInfo[] = [
  { id: 'human', label: 'Human', hint: 'biped: spine, head, arms, legs, optional fingers' },
  { id: 'quadruped', label: 'Quadruped', hint: 'four legs, neck, head and tail (dog, cat, horse…)' },
  { id: 'bird', label: 'Bird', hint: 'wings, legs, neck and tail' },
  { id: 'snake', label: 'Snake / fish', hint: 'a horizontal spine chain' },
  { id: 'tentacle', label: 'Tail / tentacle / rope', hint: 'an upright chain (plants, antennae, ropes)' },
  { id: 'prop', label: 'Prop', hint: 'root + body for rigid objects' },
];

export interface TemplateOptions {
  /** human: add three-bone fingers and a thumb */
  fingers?: boolean;
  /** chains: number of bones */
  segments?: number;
}

/** One bone of a template, in armature space. */
export interface TBone {
  name: string;
  head: V3;
  tail: V3;
  parent: string | null;
  roll?: number;
  deform?: boolean;
  rigType?: RigType;
}

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const norm = (a: V3): V3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

/** Add `.R` copies of every `.L` bone (mirrored across X = 0). */
function withMirror(bones: TBone[]): TBone[] {
  const out = bones.slice();
  for (const b of bones) {
    if (!b.name.endsWith('.L')) continue;
    out.push({
      ...b, name: flipName(b.name),
      head: [-b.head[0], b.head[1], b.head[2]], tail: [-b.tail[0], b.tail[1], b.tail[2]],
      parent: b.parent ? flipName(b.parent) : null, roll: -(b.roll ?? 0),
    });
  }
  return out;
}

/* ------------------------------------------------------------------ human */

export interface HumanFit {
  /** total height */
  H: number;
  /** left arm direction in the XY plane (x > 0), from the shoulder */
  armDir: [number, number];
  /** shoulder → fingertip length */
  armLen: number;
  shoulderY: number;
  shoulderX: number;
  hipX: number;
}

export function defaultHumanFit(H = 1.8): HumanFit {
  const a = (38 * Math.PI) / 180;
  return { H, armDir: [Math.cos(a), -Math.sin(a)], armLen: 0.42 * H, shoulderY: 0.8 * H, shoulderX: 0.085 * H, hipX: 0.09 * H };
}

function humanBones(f: HumanFit, fingers: boolean): TBone[] {
  const H = f.H;
  const P = (x: number, y: number, z: number): V3 => [x * H, y * H, z * H];
  const b: TBone[] = [
    { name: 'hips', head: P(0, 0.52, 0), tail: P(0, 0.6, -0.005), parent: null },
    { name: 'spine', head: P(0, 0.6, -0.005), tail: P(0, 0.68, -0.01), parent: 'hips' },
    { name: 'chest', head: P(0, 0.68, -0.01), tail: P(0, 0.81, -0.005), parent: 'spine' },
    { name: 'neck', head: P(0, 0.81, -0.005), tail: P(0, 0.875, 0.005), parent: 'chest' },
    { name: 'head', head: P(0, 0.875, 0.005), tail: P(0, 1, 0.005), parent: 'neck' },
  ];
  // arm along the fitted direction, elbow slightly back so IK knows which way to bend
  const d: V3 = norm([f.armDir[0], f.armDir[1], 0]);
  const A: V3 = [f.shoulderX, f.shoulderY, -0.01 * H];
  const L = f.armLen;
  const elbow = add(add(A, mul(d, L * 0.4)), [0, 0, -0.025 * H]);
  const wrist = add(A, mul(d, L * 0.76));
  const palm = add(wrist, mul(d, L * 0.12));
  b.push(
    { name: 'shoulder.L', head: P(0.018, f.shoulderY / H - 0.01, -0.005), tail: A, parent: 'chest', deform: true },
    { name: 'upper_arm.L', head: A, tail: elbow, parent: 'shoulder.L', rigType: 'arm' },
    { name: 'forearm.L', head: elbow, tail: wrist, parent: 'upper_arm.L' },
    { name: 'hand.L', head: wrist, tail: fingers ? palm : add(A, mul(d, L)), parent: 'forearm.L' },
  );
  if (fingers) {
    const z: V3 = [0, 0, 1];
    const fl = L * 0.12; // finger length
    const fingerDefs: [string, number, number][] = [['f_index', 0.016, 1], ['f_middle', 0.005, 1.08], ['f_ring', -0.006, 1], ['f_pinky', -0.016, 0.78]];
    for (const [name, off, k] of fingerDefs) {
      let p = add(palm, mul(z, off * H));
      const segs = [0.42, 0.32, 0.26];
      segs.forEach((sgm, i) => {
        const q = add(p, mul(d, fl * k * sgm));
        b.push({ name: `${name}.0${i + 1}.L`, head: p, tail: q, parent: i ? `${name}.0${i}.L` : 'hand.L' });
        p = q;
      });
    }
    const td = norm(add(mul(d, 0.55), [0, -0.1, 0.8]));
    let p = add(add(wrist, mul(d, L * 0.03)), [0, -0.005 * H, 0.012 * H]);
    [0.4, 0.33, 0.27].forEach((sgm, i) => {
      const q = add(p, mul(td, L * 0.1 * sgm));
      b.push({ name: `thumb.0${i + 1}.L`, head: p, tail: q, parent: i ? `thumb.0${i}.L` : 'hand.L' });
      p = q;
    });
  }
  const hx = f.hipX / H;
  b.push(
    { name: 'thigh.L', head: P(hx, 0.5, 0), tail: P(hx, 0.27, 0.012), parent: 'hips', rigType: 'leg' },
    { name: 'shin.L', head: P(hx, 0.27, 0.012), tail: P(hx, 0.045, -0.012), parent: 'thigh.L' },
    { name: 'foot.L', head: P(hx, 0.045, -0.012), tail: P(hx, 0.012, 0.085), parent: 'shin.L' },
    { name: 'toe.L', head: P(hx, 0.012, 0.085), tail: P(hx, 0.008, 0.13), parent: 'foot.L' },
  );
  return withMirror(b);
}

/* ------------------------------------------------------------------ animals */

/** Quadruped of length 1 (nose → tail tip), height ~0.7, width ~0.28. */
function quadrupedBones(): TBone[] {
  return withMirror([
    { name: 'hips', head: [0, 0.55, -0.25], tail: [0, 0.57, -0.12], parent: null },
    { name: 'spine', head: [0, 0.57, -0.12], tail: [0, 0.58, 0.05], parent: 'hips' },
    { name: 'chest', head: [0, 0.58, 0.05], tail: [0, 0.57, 0.18], parent: 'spine' },
    { name: 'neck', head: [0, 0.57, 0.18], tail: [0, 0.68, 0.3], parent: 'chest' },
    { name: 'head', head: [0, 0.68, 0.3], tail: [0, 0.66, 0.47], parent: 'neck' },
    { name: 'tail', head: [0, 0.56, -0.27], tail: [0, 0.57, -0.36], parent: 'hips' },
    { name: 'tail.001', head: [0, 0.57, -0.36], tail: [0, 0.55, -0.44], parent: 'tail' },
    { name: 'tail.002', head: [0, 0.55, -0.44], tail: [0, 0.51, -0.5], parent: 'tail.001' },
    { name: 'upper_arm.L', head: [0.08, 0.5, 0.17], tail: [0.08, 0.3, 0.13], parent: 'chest', rigType: 'arm' },
    { name: 'forearm.L', head: [0.08, 0.3, 0.13], tail: [0.08, 0.07, 0.16], parent: 'upper_arm.L' },
    { name: 'hand.L', head: [0.08, 0.07, 0.16], tail: [0.08, 0.01, 0.22], parent: 'forearm.L' },
    { name: 'thigh.L', head: [0.08, 0.52, -0.22], tail: [0.08, 0.32, -0.15], parent: 'hips', rigType: 'leg' },
    { name: 'shin.L', head: [0.08, 0.32, -0.15], tail: [0.08, 0.14, -0.26], parent: 'thigh.L' },
    { name: 'foot.L', head: [0.08, 0.14, -0.26], tail: [0.08, 0.02, -0.22], parent: 'shin.L' },
    { name: 'toe.L', head: [0.08, 0.02, -0.22], tail: [0.08, 0.005, -0.17], parent: 'foot.L' },
  ]);
}

/** Bird of length 1 (beak → tail), wings spread to x = ±0.6. */
function birdBones(): TBone[] {
  return withMirror([
    { name: 'hips', head: [0, 0.36, -0.12], tail: [0, 0.4, 0], parent: null },
    { name: 'chest', head: [0, 0.4, 0], tail: [0, 0.45, 0.12], parent: 'hips' },
    { name: 'neck', head: [0, 0.45, 0.12], tail: [0, 0.6, 0.2], parent: 'chest' },
    { name: 'head', head: [0, 0.6, 0.2], tail: [0, 0.62, 0.38], parent: 'neck' },
    { name: 'tail', head: [0, 0.36, -0.12], tail: [0, 0.35, -0.42], parent: 'hips' },
    { name: 'upper_arm.L', head: [0.06, 0.45, 0.08], tail: [0.22, 0.47, 0.05], parent: 'chest' },
    { name: 'forearm.L', head: [0.22, 0.47, 0.05], tail: [0.4, 0.47, 0.07], parent: 'upper_arm.L' },
    { name: 'hand.L', head: [0.4, 0.47, 0.07], tail: [0.6, 0.46, 0.02], parent: 'forearm.L' },
    { name: 'thigh.L', head: [0.05, 0.34, -0.02], tail: [0.06, 0.2, 0.04], parent: 'hips', rigType: 'leg' },
    { name: 'shin.L', head: [0.06, 0.2, 0.04], tail: [0.06, 0.05, -0.02], parent: 'thigh.L' },
    { name: 'foot.L', head: [0.06, 0.05, -0.02], tail: [0.06, 0.005, 0.07], parent: 'shin.L' },
  ]);
}

function chainBones(from: V3, to: V3, n: number, base: string, lastName?: string): TBone[] {
  const out: TBone[] = [];
  n = Math.max(1, Math.min(64, Math.round(n)));
  for (let i = 0; i < n; i++) {
    const t0 = i / n, t1 = (i + 1) / n;
    const name = i === n - 1 && lastName ? lastName : i === 0 ? base : `${base}.${String(i).padStart(3, '0')}`;
    out.push({
      name,
      head: [from[0] + (to[0] - from[0]) * t0, from[1] + (to[1] - from[1]) * t0, from[2] + (to[2] - from[2]) * t0],
      tail: [from[0] + (to[0] - from[0]) * t1, from[1] + (to[1] - from[1]) * t1, from[2] + (to[2] - from[2]) * t1],
      parent: i ? out[i - 1].name : null,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ fitting */

export interface Bounds { min: V3; max: V3; }

export function pointsBounds(pts: V3[]): Bounds {
  const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let k = 0; k < 3; k++) { if (p[k] < min[k]) min[k] = p[k]; if (p[k] > max[k]) max[k] = p[k]; }
  if (!pts.length) return { min: [-0.5, 0, -0.5], max: [0.5, 1.8, 0.5] };
  return { min, max };
}

/**
 * Guess a human's proportions from its vertices (in a frame where the figure
 * stands on y = min and faces +Z, centred at x = 0). Detects T / A pose arms
 * from the widest horizontal slice in the upper body.
 */
export function fitHuman(pts: V3[]): HumanFit {
  const b = pointsBounds(pts);
  const H = Math.max(1e-3, b.max[1] - b.min[1]);
  const f = defaultHumanFit(H);
  const y0 = b.min[1];
  // legs: mean |x| of the lower body
  let sx = 0, nx = 0;
  for (const p of pts) { const y = (p[1] - y0) / H; if (y > 0.1 && y < 0.4) { sx += Math.abs(p[0]); nx++; } }
  if (nx) f.hipX = Math.min(0.15 * H, Math.max(0.05 * H, sx / nx));
  // arms: the furthest vertex in the upper body
  let reach = 0, reachY = 0;
  for (const p of pts) {
    const y = (p[1] - y0) / H;
    if (y < 0.35 || y > 0.95) continue;
    const x = Math.abs(p[0]);
    if (x > reach) { reach = x; reachY = p[1] - y0; }
  }
  // chest half width: typical |x| of the chest slice (inner 60 % of points)
  const chest: number[] = [];
  for (const p of pts) { const y = (p[1] - y0) / H; if (y > 0.7 && y < 0.78) chest.push(Math.abs(p[0])); }
  chest.sort((a, c) => a - c);
  const chestX = chest.length ? chest[Math.floor(chest.length * 0.6)] : 0.1 * H;
  f.shoulderX = Math.min(0.13 * H, Math.max(0.05 * H, chestX * 0.75));
  if (reach > f.shoulderX + 0.2 * H) {
    // arms stand out from the body: aim from the shoulder to the fingertips
    const dx = reach - f.shoulderX, dy = reachY - f.shoulderY;
    const l = Math.hypot(dx, dy);
    f.armDir = [dx / l, dy / l];
    f.armLen = Math.min(0.55 * H, Math.max(0.3 * H, l));
  }
  return f;
}

/** Fit a template's raw bones into bounds (per-axis scaling, clamped to stay plausible). */
function fitBones(bones: TBone[], into: Bounds, keepRatio = 0.35): TBone[] {
  const src = pointsBounds(bones.flatMap((b) => [b.head, b.tail]));
  const size = (bb: Bounds) => [bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]];
  const ss = size(src), ds = size(into);
  const s = [0, 1, 2].map((k) => (ss[k] > 1e-6 ? ds[k] / ss[k] : 1));
  // don't let one axis get squashed far below the others (folded wings, tails curled…)
  const ref = Math.max(s[1], s[2]);
  s[0] = Math.max(ref * keepRatio, Math.min(ref * 2.5, s[0] || ref));
  const cx = (src.min[0] + src.max[0]) / 2, cz = (src.min[2] + src.max[2]) / 2;
  const dcx = (into.min[0] + into.max[0]) / 2, dcz = (into.min[2] + into.max[2]) / 2;
  const map = (p: V3): V3 => [dcx + (p[0] - cx) * s[0], into.min[1] + (p[1] - src.min[1]) * s[1], dcz + (p[2] - cz) * s[2]];
  return bones.map((b) => ({ ...b, head: map(b.head), tail: map(b.tail) }));
}

/**
 * Template bones fitted to `pts` (points in the armature's space, figure on
 * y = min, facing +Z). With no points the template has a default size.
 */
export function templateBones(id: TemplateId, opts: TemplateOptions = {}, pts: V3[] = []): TBone[] {
  const has = pts.length > 3;
  const b = has ? pointsBounds(pts) : null;
  switch (id) {
    case 'human': {
      if (!has) return humanBones(defaultHumanFit(), !!opts.fingers);
      const cx = (b!.min[0] + b!.max[0]) / 2;
      // centre the torso: mean z of the body core
      let sz = 0, nz = 0;
      const H = b!.max[1] - b!.min[1];
      for (const p of pts) { const y = (p[1] - b!.min[1]) / H; if (y > 0.4 && y < 0.75 && Math.abs(p[0] - cx) < 0.15 * H) { sz += p[2]; nz++; } }
      const cz = nz ? sz / nz : (b!.min[2] + b!.max[2]) / 2;
      const local = pts.map((p) => [p[0] - cx, p[1] - b!.min[1], p[2] - cz] as V3);
      return humanBones(fitHuman(local), !!opts.fingers).map((x) => ({ ...x, head: [x.head[0] + cx, x.head[1] + b!.min[1], x.head[2] + cz], tail: [x.tail[0] + cx, x.tail[1] + b!.min[1], x.tail[2] + cz] }));
    }
    case 'quadruped': return has ? fitBones(quadrupedBones(), b!) : fitBones(quadrupedBones(), { min: [-0.15, 0, -0.5], max: [0.15, 0.7, 0.5] });
    case 'bird': return has ? fitBones(birdBones(), b!, 0.25) : birdBones();
    case 'snake': {
      const n = opts.segments ?? 10;
      if (!has) return chainBones([0, 0.1, -1], [0, 0.1, 1], n, 'spine', 'head');
      const y = b!.min[1] + (b!.max[1] - b!.min[1]) * 0.4;
      const alongX = b!.max[0] - b!.min[0] > b!.max[2] - b!.min[2];
      const cx = (b!.min[0] + b!.max[0]) / 2, cz = (b!.min[2] + b!.max[2]) / 2;
      return alongX ? chainBones([b!.min[0], y, cz], [b!.max[0], y, cz], n, 'spine', 'head') : chainBones([cx, y, b!.min[2]], [cx, y, b!.max[2]], n, 'spine', 'head');
    }
    case 'tentacle': {
      const n = opts.segments ?? 6;
      if (!has) return chainBones([0, 0, 0], [0, 1.5, 0], n, 'chain');
      const cx = (b!.min[0] + b!.max[0]) / 2, cz = (b!.min[2] + b!.max[2]) / 2;
      return chainBones([cx, b!.min[1], cz], [cx, b!.max[1], cz], n, 'chain');
    }
    case 'prop': {
      if (!has) return [{ name: 'body', head: [0, 0, 0], tail: [0, 1, 0], parent: null }];
      const cx = (b!.min[0] + b!.max[0]) / 2, cz = (b!.min[2] + b!.max[2]) / 2;
      const h = Math.max(1e-3, b!.max[1] - b!.min[1]);
      return [{ name: 'body', head: [cx, b!.min[1], cz], tail: [cx, b!.min[1] + h * 0.6, cz], parent: null }];
    }
  }
}

/** Build armature data (joint mesh + bones) from template bones; coincident joints are shared. */
export function buildArmature(bones: TBone[], template?: TemplateId): { mesh: Mesh; arm: Armature } {
  const mesh = new Mesh();
  const arm = newArmature();
  const joints = new Map<string, number>();
  const joint = (p: V3) => {
    const k = p.map((x) => Math.round(x * 1e5)).join(',');
    let i = joints.get(k);
    if (i === undefined) { i = mesh.addVert(p); joints.set(k, i); }
    return i;
  };
  const index = new Map<string, number>();
  for (const b of bones) {
    index.set(b.name, arm.bones.length);
    arm.bones.push({
      name: b.name, parent: -1, head: joint(b.head), tail: joint(b.tail), roll: b.roll ?? 0,
      deform: b.deform !== false, pose: identityPose(), ...(b.rigType ? { rigType: b.rigType } : {}),
    });
  }
  bones.forEach((b, i) => { arm.bones[i].parent = b.parent ? index.get(b.parent) ?? -1 : -1; });
  if (template) arm.template = template;
  syncJointMesh(mesh, arm);
  mesh.clearSelection();
  return { mesh, arm };
}

/* ------------------------------------------------------------------ generated controls */

export interface Limb {
  kind: RigType;
  /** upper (thigh / upper arm), lower (shin / forearm) and end (foot / hand) bones */
  upper: number;
  lower: number;
  end: number;
  /** generated IK control and pole (-1 if not generated) */
  target: number;
  pole: number;
  /** IK currently on */
  ik: boolean;
  label: string;
}

const firstChild = (arm: Armature, i: number) => {
  const kids = arm.bones.map((b, k) => (b.parent === i && !b.gen ? k : -1)).filter((k) => k >= 0);
  return kids.find((k) => arm.bones[k].head === arm.bones[i].tail) ?? kids[0] ?? -1;
};

const stem = (name: string) => name.replace(/([._][LRlr])$/, '');
const sideOf = (name: string) => name.match(/([._][LRlr])$/)?.[1] ?? '';

/** Limbs tagged with a rig type (upper → lower → end chains). */
export function findLimbs(arm: Armature): Limb[] {
  const out: Limb[] = [];
  arm.bones.forEach((b, i) => {
    if (!b.rigType) return;
    const lower = firstChild(arm, i);
    const end = lower >= 0 ? firstChild(arm, lower) : -1;
    if (end < 0) return;
    const ik = arm.bones[lower].ik;
    const side = sideOf(b.name).replace(/[._]/, '');
    const pretty = b.rigType === 'arm' ? 'Arm' : 'Leg';
    out.push({
      kind: b.rigType, upper: i, lower, end,
      target: ik && ik.target >= 0 ? ik.target : -1,
      pole: ik && ik.pole >= 0 ? ik.pole : -1,
      ik: !!ik?.enabled && ik.target >= 0,
      label: `${pretty}${side ? ` ${side.toUpperCase()}` : ''} (${stem(b.name)})`,
    });
  });
  // arms first, then legs; left before right
  return out.sort((a, b) => (a.kind === b.kind ? a.label.localeCompare(b.label) : a.kind === 'arm' ? -1 : 1));
}

/** Overall size of an armature (for control sizes). */
function rigSize(mesh: Mesh): number {
  const b = pointsBounds(mesh.verts);
  return Math.max(0.1, b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
}

/**
 * Rigify-style "Generate": add (or update) a root bone, IK controls with
 * poles for every tagged limb, and make hands / feet follow their control.
 * Generated bones are marked `gen` and refreshed on the next run, keeping
 * their names so existing animation keeps working. Returns the number of
 * limbs rigged.
 */
export function generateControls(mesh: Mesh, arm: Armature): number {
  const size = rigSize(mesh);
  const byName = (n: string) => arm.bones.findIndex((b) => b.name === n);
  const used = new Set<number>();
  const ensure = (name: string, head: V3, tail: V3, parent: number, shape: BoneShape, roll = 0): number => {
    let i = byName(name);
    if (i >= 0 && !arm.bones[i].gen) { name = `${name}.ctrl`; i = byName(name); }
    if (i < 0) {
      arm.bones.push({ name, parent, head: mesh.addVert(head), tail: mesh.addVert(tail), roll, deform: false, pose: identityPose(), gen: true, shape });
      i = arm.bones.length - 1;
    } else {
      const b = arm.bones[i];
      // fresh joints so moving a control never drags a deform bone's joint
      b.head = mesh.addVert(head); b.tail = mesh.addVert(tail);
      b.parent = parent; b.roll = roll; b.deform = false; b.shape = shape;
    }
    used.add(i);
    return i;
  };
  // root: on the ground under the rig, lying forward
  const bb = pointsBounds(arm.bones.filter((b) => !b.gen).flatMap((b) => [mesh.verts[b.head], mesh.verts[b.tail]]));
  const cx = (bb.min[0] + bb.max[0]) / 2, cz = (bb.min[2] + bb.max[2]) / 2;
  const root = ensure('root', [cx, bb.min[1], cz], [cx, bb.min[1], cz + size * 0.3], -1, 'root');
  arm.bones.forEach((b, i) => { if (!b.gen && (b.parent < 0 || b.parent === root) && i !== root) b.parent = root; });
  let n = 0;
  for (const limb of findLimbs(arm)) {
    const U = arm.bones[limb.upper], Lw = arm.bones[limb.lower], E = arm.bones[limb.end];
    const A = new THREE.Vector3(...mesh.verts[U.head]);
    const J = new THREE.Vector3(...mesh.verts[Lw.head]);
    const W = new THREE.Vector3(...mesh.verts[E.head]);
    const side = sideOf(U.name);
    // IK control: a copy of the hand / foot
    const t = ensure(`${stem(E.name)}_ik${side}`, mesh.verts[E.head], mesh.verts[E.tail], root, 'ik', E.roll);
    // pole: in front of the knee / behind the elbow, a bit more than a bone length away
    const axis = W.clone().sub(A);
    const perp = J.clone().sub(A);
    if (axis.lengthSq() > 1e-12) perp.addScaledVector(axis.clone().normalize(), -perp.dot(axis.clone().normalize()));
    const len = boneLength(mesh, U) || size * 0.1;
    if (perp.length() < len * 0.02) perp.set(0, 0, limb.kind === 'leg' ? 1 : -1);
    perp.normalize();
    const ph = J.clone().addScaledVector(perp, len * 1.1);
    const p = ensure(`${stem(U.name)}_pole${side}`, [ph.x, ph.y, ph.z], [ph.x, ph.y + len * 0.25, ph.z], root, 'pole');
    Lw.ik = { enabled: true, target: t, chain: 2, pole: p, poleAngle: 0 };
    E.follow = { enabled: true, target: t };
    n++;
  }
  // drop generated bones that are no longer needed
  const stale = arm.bones.map((b, i) => (b.gen && !used.has(i) ? i : -1)).filter((i) => i >= 0);
  if (stale.length) deleteBones(mesh, arm, new Set(stale));
  else syncJointMesh(mesh, arm);
  return n;
}

/** Remove every generated control (undo "Generate"). */
export function removeControls(mesh: Mesh, arm: Armature) {
  const idx = new Set(arm.bones.map((b, i) => (b.gen ? i : -1)).filter((i) => i >= 0));
  arm.bones.forEach((b) => {
    if (b.ik && (idx.has(b.ik.target) || idx.has(b.ik.pole))) delete b.ik;
    if (b.follow && idx.has(b.follow.target)) delete b.follow;
  });
  deleteBones(mesh, arm, idx);
}

/* ------------------------------------------------------------------ IK / FK switching */

/**
 * Switch a limb between IK and FK, snapping so the pose doesn't jump:
 *  IK → FK: the solved rotations become the bones' own pose;
 *  FK → IK: the control and pole move to where the FK limb is.
 */
export function setLimbIK(mesh: Mesh, arm: Armature, limb: Limb, on: boolean) {
  const Lw = arm.bones[limb.lower], E = arm.bones[limb.end];
  if (!Lw.ik || limb.target < 0) return;
  if (!on) {
    const ev = evalArmature(mesh, arm);
    for (const i of [limb.upper, limb.lower, limb.end]) arm.bones[i].pose = clonePose(ev.poses[i]);
    Lw.ik.enabled = false;
    if (E.follow) E.follow.enabled = false;
    return;
  }
  // FK → IK
  Lw.ik.enabled = false;
  if (E.follow) E.follow.enabled = false;
  const ev = evalArmature(mesh, arm);
  const restInv = ev.rest.map((m) => m.clone().invert());
  const placeAt = (i: number, world: THREE.Matrix4, keepRot: boolean) => {
    const local = parentBase(arm, i, ev.rest, restInv, ev.posed).invert().multiply(world);
    const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
    local.decompose(p, q, s);
    const b = arm.bones[i];
    b.pose = { rot: keepRot ? [...b.pose.rot] as [number, number, number, number] : [q.x, q.y, q.z, q.w], loc: [p.x, p.y, p.z], scale: [...b.pose.scale] as V3 };
  };
  // control takes the hand / foot's world frame
  placeAt(limb.target, ev.posed[limb.end], false);
  // pole: out from the current elbow / knee
  if (limb.pole >= 0) {
    const A = new THREE.Vector3().setFromMatrixPosition(ev.posed[limb.upper]);
    const J = new THREE.Vector3().setFromMatrixPosition(ev.posed[limb.lower]);
    const W = new THREE.Vector3().setFromMatrixPosition(ev.posed[limb.end]);
    const axis = W.clone().sub(A).normalize();
    const perp = J.clone().sub(A);
    perp.addScaledVector(axis, -perp.dot(axis));
    if (perp.lengthSq() > 1e-12) {
      const restPole = new THREE.Vector3().setFromMatrixPosition(ev.rest[limb.pole]);
      const restJ = new THREE.Vector3().setFromMatrixPosition(ev.rest[limb.lower]);
      const d = Math.max(restPole.distanceTo(restJ), 1e-3);
      const at = J.clone().addScaledVector(perp.normalize(), d);
      const world = ev.posed[limb.pole].clone().setPosition(at);
      placeAt(limb.pole, world, true);
    }
  }
  // hand / foot rotation now comes from the control
  E.pose = { ...E.pose, rot: [0, 0, 0, 1] };
  Lw.ik.enabled = true;
  if (E.follow) E.follow.enabled = true;
}
