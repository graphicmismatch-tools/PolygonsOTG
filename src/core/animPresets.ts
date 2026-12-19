import * as THREE from 'three';
import { Mesh } from './mesh';
import { V3 } from './vec';
import { Action, Armature, Key, PoseXf, Interp, evalArmature, identityPose, newAction, isAncestor } from './armature';
import { findLimbs, setLimbIK, Limb } from './rigTemplates';

/* ======================================================================
 * Procedural starter animations for template rigs. Motions are described
 * in world terms (swing forward, lift up) and converted into each bone's
 * rest frame, so they work with fitted rigs of any size and arm pose.
 * Characters face +Z; their left is +X.
 * ==================================================================== */

export type PresetId = 'walk' | 'run' | 'idle' | 'wave' | 'jump' | 'quadWalk' | 'quadIdle' | 'flap' | 'slither' | 'sway' | 'bounce' | 'spin';

export interface PresetInfo { id: PresetId; label: string; hint: string; }

const ALL: Record<PresetId, PresetInfo> = {
  walk: { id: 'walk', label: 'Walk cycle', hint: '24 frames, loops' },
  run: { id: 'run', label: 'Run cycle', hint: '16 frames, loops' },
  idle: { id: 'idle', label: 'Idle / breathing', hint: '48 frames, loops' },
  wave: { id: 'wave', label: 'Wave hello', hint: 'right arm, 36 frames' },
  jump: { id: 'jump', label: 'Jump', hint: 'crouch, take off, land, 30 frames' },
  quadWalk: { id: 'quadWalk', label: 'Walk cycle', hint: 'four-legged gait, 32 frames' },
  quadIdle: { id: 'quadIdle', label: 'Idle + tail wag', hint: '32 frames, loops' },
  flap: { id: 'flap', label: 'Wing flap', hint: '16 frames, loops' },
  slither: { id: 'slither', label: 'Slither / swim', hint: 'travelling wave, 24 frames' },
  sway: { id: 'sway', label: 'Sway', hint: 'travelling wave, 48 frames' },
  bounce: { id: 'bounce', label: 'Bounce', hint: 'squash and stretch, 24 frames' },
  spin: { id: 'spin', label: 'Turntable spin', hint: '48 frames, loops' },
};

const has = (arm: Armature, ...names: string[]) => names.every((n) => arm.bones.some((b) => b.name === n));

/** Presets that make sense for this armature (by template, else by bone names). */
export function presetsFor(arm: Armature): PresetInfo[] {
  const t = arm.template;
  const ids: PresetId[] = [];
  const biped = has(arm, 'hips', 'thigh.L', 'thigh.R', 'shin.L', 'shin.R');
  const arms = has(arm, 'upper_arm.L', 'upper_arm.R', 'forearm.L', 'forearm.R');
  if (t === 'quadruped' || (!t && biped && arms && arm.bones.some((b) => b.name.startsWith('tail')) && !has(arm, 'shoulder.L'))) ids.push('quadWalk', 'quadIdle');
  else if (t === 'bird') ids.push('flap');
  else if (t === 'snake') ids.push('slither');
  else if (t === 'tentacle') ids.push('sway');
  else if (t === 'prop') ids.push('bounce', 'spin');
  else if (biped) { ids.push('walk', 'run', 'idle', 'jump'); if (arms) ids.push('wave'); }
  else if (arm.bones.length > 2) ids.push('sway');
  if (!ids.includes('bounce') && arm.bones.some((b) => b.name === 'root')) ids.push('bounce');
  if (!ids.includes('spin')) ids.push('spin');
  return ids.map((i) => ALL[i]);
}

/* ------------------------------------------------------------------ builder */

class Builder {
  rest: THREE.Matrix4[];
  restQ: THREE.Quaternion[];
  keys = new Map<number, Key[]>();
  /** rig height (or length for animals) */
  size: number;
  constructor(public mesh: Mesh, public arm: Armature) {
    const ev = evalArmature(mesh, arm, false);
    this.rest = ev.rest;
    this.restQ = ev.rest.map((m) => new THREE.Quaternion().setFromRotationMatrix(m));
    let lo = Infinity, hi = -Infinity, zl = Infinity, zh = -Infinity;
    for (const p of mesh.verts) { lo = Math.min(lo, p[1]); hi = Math.max(hi, p[1]); zl = Math.min(zl, p[2]); zh = Math.max(zh, p[2]); }
    this.size = Math.max(1e-3, hi - lo, (zh - zl) * 0.7);
  }
  i(name: string) { return this.arm.bones.findIndex((b) => b.name === name); }
  head(i: number) { return new THREE.Vector3().setFromMatrixPosition(this.rest[i]); }
  dir(i: number) { return new THREE.Vector3(0, 1, 0).applyQuaternion(this.restQ[i]); }
  /** Local rotation of bone i for a world-space rotation (relative to its parent's motion). */
  localRot(i: number, q: THREE.Quaternion): [number, number, number, number] {
    const l = this.restQ[i].clone().invert().multiply(q).multiply(this.restQ[i]);
    return [l.x, l.y, l.z, l.w];
  }
  localLoc(i: number, d: V3): V3 {
    const v = new THREE.Vector3(...d).applyQuaternion(this.restQ[i].clone().invert());
    return [v.x, v.y, v.z];
  }
  /** Add a key: world rotation q (or null), world offset d (or null), scale. */
  key(i: number, frame: number, q: THREE.Quaternion | null, d: V3 | null = null, scale: V3 = [1, 1, 1], interp: Interp = 'ease') {
    if (i < 0) return;
    const pose: PoseXf = identityPose();
    if (q) pose.rot = this.localRot(i, q);
    if (d) pose.loc = this.localLoc(i, d);
    pose.scale = scale;
    const list = this.keys.get(i) ?? [];
    const at = list.findIndex((k) => k.frame === frame);
    const k: Key = { frame, pose, interp };
    if (at >= 0) list[at] = k; else list.push(k);
    list.sort((a, b) => a.frame - b.frame);
    this.keys.set(i, list);
  }
  action(name: string, start: number, end: number, fps = 24): Action {
    const a = newAction(name);
    a.start = start; a.end = end; a.fps = fps;
    for (const [i, list] of this.keys) a.tracks[this.arm.bones[i].name] = list;
    return a;
  }
}

const rot = (axis: THREE.Vector3 | V3, deg: number) => new THREE.Quaternion().setFromAxisAngle(axis instanceof THREE.Vector3 ? axis.clone().normalize() : new THREE.Vector3(...axis).normalize(), (deg * Math.PI) / 180);
const X: V3 = [1, 0, 0], Y: V3 = [0, 1, 0], Z: V3 = [0, 0, 1];

/**
 * Arm helper: a rotation that first relaxes a T / A posed arm down to ~20°
 * from vertical, then swings it forward (+) / back (−) by `swing` degrees.
 */
function armRot(b: Builder, i: number, side: 1 | -1, swing: number, raise = 0): THREE.Quaternion {
  const d = b.dir(i);
  const down = new THREE.Vector3(0, -1, 0);
  const ang = (d.angleTo(down) * 180) / Math.PI;
  // rotate about Z (forward axis): the left arm goes down with a negative angle
  const relax = rot(Z, -side * Math.max(0, ang - 20 - raise));
  const relaxed = d.clone().applyQuaternion(relax);
  const axis = relaxed.clone().cross(new THREE.Vector3(0, 0, 1));
  if (axis.lengthSq() < 1e-8) axis.set(1, 0, 0);
  return rot(axis, swing).multiply(relax);
}

/** The forearm bends forward around the relaxed elbow axis. */
function elbowRot(b: Builder, upper: number, side: 1 | -1, bend: number): THREE.Quaternion {
  const relax = armRot(b, upper, side, 0);
  const relaxed = b.dir(upper).applyQuaternion(relax);
  const axis = relaxed.clone().cross(new THREE.Vector3(0, 0, 1)).applyQuaternion(relax.clone().invert());
  if (axis.lengthSq() < 1e-8) axis.set(1, 0, 0);
  return rot(axis, bend);
}

interface LegCtl { limb: Limb | null; thigh: number; shin: number; target: number; }

function legs(b: Builder, names: [string, string][]): LegCtl[] {
  const limbs = findLimbs(b.arm);
  return names.map(([thigh, shin]) => {
    const ti = b.i(thigh);
    const limb = limbs.find((l) => l.upper === ti && l.ik) ?? null;
    return { limb, thigh: ti, shin: b.i(shin), target: limb ? limb.target : -1 };
  });
}

/**
 * Foot placement for one leg at one frame: forward offset z (world), lift y.
 * IK legs move their control; FK legs rotate thigh / shin to approximate it.
 */
function footKey(b: Builder, leg: LegCtl, frame: number, z: number, lift: number, toe: number, interp: Interp = 'ease') {
  if (leg.limb && leg.target >= 0) {
    b.key(leg.target, frame, rot(X, toe), [0, lift, z], [1, 1, 1], interp);
    return;
  }
  const legLen = Math.max(1e-3, b.head(leg.thigh).y - (leg.shin >= 0 ? b.head(leg.shin).y : 0)) * 2;
  // thigh pitch from the stride, knee bend from the lift
  const pitch = (-Math.atan2(z, legLen) * 180) / Math.PI;
  const knee = Math.min(80, (lift / legLen) * 220);
  b.key(leg.thigh, frame, rot(X, pitch - knee * 0.5), null, [1, 1, 1], interp);
  if (leg.shin >= 0) b.key(leg.shin, frame, rot(X, knee), null, [1, 1, 1], interp);
}

/** Arms are animated in FK: switch IK arms to FK first. */
function armsToFK(mesh: Mesh, arm: Armature) {
  for (const l of findLimbs(arm)) if (l.kind === 'arm' && l.ik) setLimbIK(mesh, arm, l, false);
}

/* ------------------------------------------------------------------ biped */

function cycle(b: Builder, opts: { frames: number; stride: number; lift: number; bob: [number, number]; sway: number; armSwing: number; elbow: number; lean: number }) {
  const { frames } = opts;
  const S = b.size;
  const F = (t: number) => 1 + Math.round(t * frames);
  const [L, R] = legs(b, [['thigh.L', 'shin.L'], ['thigh.R', 'shin.R']]);
  const st = opts.stride * S, lift = opts.lift * S;
  // contact (front), passing (planted), contact (back), passing (lifted) — as z, lift, toe°
  const state = (t: number): [number, number, number] => {
    const q = Math.round((((t % 1) + 1) % 1) * 4) % 4;
    return ([[st / 2, 0, -12], [0, 0, 0], [-st / 2, 0, 18], [0, lift, 10]] as [number, number, number][])[q];
  };
  for (const t of [0, 0.25, 0.5, 0.75, 1]) {
    footKey(b, L, F(t), ...state(t));
    footKey(b, R, F(t), ...state(t + 0.5));
  }
  const hips = b.i('hips');
  const [lo, hi] = opts.bob;
  for (const [t, y, s] of [[0, lo, -1], [0.25, hi, 0], [0.5, lo, 1], [0.75, hi, 0], [1, lo, -1]] as [number, number, number][]) {
    b.key(hips, F(t), rot(Y, s * opts.sway).multiply(rot(X, opts.lean * 0.3)), [0, y * S, 0]);
    b.key(b.i('chest'), F(t), rot(Y, -s * opts.sway * 1.4).multiply(rot(X, opts.lean * 0.5)));
    b.key(b.i('spine'), F(t), rot(X, opts.lean * 0.2));
    b.key(b.i('head'), F(t), rot(X, -opts.lean * 0.6 + (y === hi ? -1.5 : 1.5)));
    // arms swing against the legs: left arm back when the left foot is front
    for (const [up, fo, side] of [['upper_arm.L', 'forearm.L', 1], ['upper_arm.R', 'forearm.R', -1]] as [string, string, 1 | -1][]) {
      const ui = b.i(up);
      if (ui < 0) continue;
      const swing = s * side * opts.armSwing;
      b.key(ui, F(t), armRot(b, ui, side, swing));
      b.key(b.i(fo), F(t), elbowRot(b, ui, side, opts.elbow + Math.max(0, swing) * 0.6));
    }
  }
}

function idle(b: Builder) {
  const S = b.size;
  for (const [f, breath, look] of [[1, 0, 0], [13, 0.5, 4], [25, 1, 0], [37, 0.5, -4], [49, 0, 0]] as [number, number, number][]) {
    b.key(b.i('hips'), f, null, [0, -0.004 * S * breath, 0]);
    b.key(b.i('chest'), f, rot(X, -1.5 * breath), null, [1 + 0.01 * breath, 1, 1 + 0.015 * breath]);
    b.key(b.i('head'), f, rot(Y, look).multiply(rot(X, breath)));
    for (const [up, fo, side] of [['upper_arm.L', 'forearm.L', 1], ['upper_arm.R', 'forearm.R', -1]] as [string, string, 1 | -1][]) {
      const ui = b.i(up);
      if (ui < 0) continue;
      b.key(ui, f, armRot(b, ui, side, 2 * breath, 2 * breath));
      b.key(b.i(fo), f, elbowRot(b, ui, side, 8 + 3 * breath));
    }
  }
  const [L, R] = legs(b, [['thigh.L', 'shin.L'], ['thigh.R', 'shin.R']]);
  for (const f of [1, 49]) { footKey(b, L, f, 0, 0, 0); footKey(b, R, f, 0, 0, 0); }
}

function wave(b: Builder) {
  const up = b.i('upper_arm.R'), fo = b.i('forearm.R');
  const d = b.dir(up);
  const raise = new THREE.Quaternion().setFromUnitVectors(d, new THREE.Vector3(-0.55, 0.65, 0.25).normalize());
  const frames = [1, 7, 12, 17, 22, 27, 32, 37];
  frames.forEach((f, k) => {
    const first = k === 0, last = k === frames.length - 1;
    b.key(up, f, first || last ? armRot(b, up, -1, 0) : raise);
    // forearm points up and swings side to side around the forward axis
    const swing = first || last ? 0 : k % 2 ? 25 : -25;
    const target = new THREE.Vector3(0, 1, 0.15).normalize().applyQuaternion(rot(Z, swing));
    const world = new THREE.Quaternion().setFromUnitVectors(b.dir(fo), target);
    b.key(fo, f, first || last ? elbowRot(b, up, -1, 8) : raise.clone().invert().multiply(world));
    b.key(b.i('head'), f, rot(Y, first || last ? 0 : -6).multiply(rot(Z, first || last ? 0 : 3)));
    b.key(b.i('chest'), f, rot(Z, first || last ? 0 : 2));
  });
  const ul = b.i('upper_arm.L');
  if (ul >= 0) for (const f of [1, 37]) { b.key(ul, f, armRot(b, ul, 1, 0)); b.key(b.i('forearm.L'), f, elbowRot(b, ul, 1, 8)); }
}

function jump(b: Builder) {
  const S = b.size;
  const [L, R] = legs(b, [['thigh.L', 'shin.L'], ['thigh.R', 'shin.R']]);
  // frame, hips y, crouch (0..1), arms swing
  const beats: [number, number, number, number][] = [[1, 0, 0, 0], [8, -0.12, 1, -35], [12, 0.06, 0, 40], [17, 0.3, 0.2, 60], [22, 0.06, 0, 30], [26, -0.1, 0.8, -15], [31, 0, 0, 0]];
  for (const [f, y, c, sw] of beats) {
    const air = y > 0.05;
    b.key(b.i('hips'), f, rot(X, 18 * c), [0, y * S, 0]);
    b.key(b.i('chest'), f, rot(X, 12 * c - (air ? 5 : 0)));
    b.key(b.i('head'), f, rot(X, -14 * c));
    for (const leg of [L, R]) {
      if (leg.limb) footKey(b, leg, f, 0, air ? (y - 0.03) * S : 0, air ? 20 : 0);
      else { footKey(b, leg, f, 0, c * 0.12 * S, 0); }
    }
    for (const [up, fo, side] of [['upper_arm.L', 'forearm.L', 1], ['upper_arm.R', 'forearm.R', -1]] as [string, string, 1 | -1][]) {
      const ui = b.i(up);
      if (ui < 0) continue;
      b.key(ui, f, armRot(b, ui, side, sw, air ? 20 : 0));
      b.key(b.i(fo), f, elbowRot(b, ui, side, 15 + c * 20));
    }
  }
}

/* ------------------------------------------------------------------ animals & chains */

function quadWalk(b: Builder) {
  const S = b.size, frames = 32;
  const set = legs(b, [['thigh.L', 'shin.L'], ['thigh.R', 'shin.R'], ['upper_arm.L', 'forearm.L'], ['upper_arm.R', 'forearm.R']]);
  // lateral-sequence walk: LH, LF, RH, RF a quarter cycle apart
  const offset = [0, 0.5, 0.25, 0.75];
  const st = 0.16 * S, lift = 0.06 * S;
  set.forEach((leg, k) => {
    if (leg.thigh < 0) return;
    for (let s = 0; s <= 8; s++) {
      const p = ((s / 8 + offset[k]) % 1 + 1) % 1;
      // stance 0..0.65 slides back, swing lifts it forward
      let z: number, y = 0;
      if (p < 0.65) z = st / 2 - (p / 0.65) * st;
      else { const q = (p - 0.65) / 0.35; z = -st / 2 + q * st; y = Math.sin(q * Math.PI) * lift; }
      footKey(b, leg, 1 + s * (frames / 8), z, y, y > 0 ? 15 : 0, 'linear');
    }
  });
  for (let s = 0; s <= 4; s++) {
    const f = 1 + s * 8, w = s % 2 ? 1 : -1;
    b.key(b.i('hips'), f, rot(Z, 2 * w), [0, (s % 2 ? 0.006 : -0.004) * S, 0]);
    b.key(b.i('chest'), f, rot(Z, -2 * w));
    b.key(b.i('head'), f, rot(X, s % 2 ? 3 : -2));
  }
  tailWag(b, frames, 12);
}

function tailWag(b: Builder, frames: number, amp: number) {
  const tails = b.arm.bones.map((x, i) => (x.name.startsWith('tail') ? i : -1)).filter((i) => i >= 0);
  tails.forEach((ti, k) => {
    for (let s = 0; s <= 4; s++) b.key(ti, 1 + s * (frames / 4), rot(Y, Math.sin((s / 4 - k * 0.12) * Math.PI * 2) * amp));
  });
}

function quadIdle(b: Builder) {
  const S = b.size;
  for (const [f, k] of [[1, 0], [17, 1], [33, 0]] as [number, number][]) {
    b.key(b.i('chest'), f, null, [0, 0.004 * S * k, 0], [1 + 0.015 * k, 1, 1 + 0.01 * k]);
    b.key(b.i('head'), f, rot(Y, k ? 8 : 0).multiply(rot(X, k ? -4 : 0)));
  }
  tailWag(b, 32, 22);
}

function flap(b: Builder) {
  const S = b.size;
  for (const [f, up, lag] of [[1, 45, -10], [5, 10, 25], [9, -35, 10], [13, 5, -25], [17, 45, -10]] as [number, number, number][]) {
    for (const [side, s] of [['L', 1], ['R', -1]] as [string, 1 | -1][]) {
      b.key(b.i(`upper_arm.${side}`), f, rot(Z, s * up));
      b.key(b.i(`forearm.${side}`), f, rot(Z, s * lag));
      b.key(b.i(`hand.${side}`), f, rot(Z, s * lag * 0.7));
    }
    b.key(b.i('hips'), f, null, [0, (-up / 45) * 0.03 * S, 0]);
    b.key(b.i('tail'), f, rot(X, up / 10));
    b.key(b.i('head'), f, rot(X, -up / 15));
  }
}

/** A travelling sine wave down a chain (snake slither or upright sway). */
function wave3(b: Builder, frames: number, axis: V3, amp: number, wavelength: number) {
  const chain = b.arm.bones.map((_, i) => i).filter((i) => !b.arm.bones[i].gen);
  const depth = (i: number) => chain.filter((k) => isAncestor(b.arm, k, i)).length;
  const steps = 8;
  for (const i of chain) {
    const d = depth(i);
    for (let s = 0; s <= steps; s++) b.key(i, 1 + (s * frames) / steps, rot(axis, Math.sin((s / steps - d / wavelength) * Math.PI * 2) * amp), null, [1, 1, 1], 'linear');
  }
}

function bounce(b: Builder) {
  const S = b.size;
  const root = b.i('root') >= 0 ? b.i('root') : b.arm.bones.findIndex((x) => x.parent < 0);
  const body = b.i('body') >= 0 ? b.i('body') : b.i('hips');
  for (const [f, y, sq] of [[1, 0, 0.8], [4, 0.15, 1.15], [13, 0.55, 1], [22, 0.15, 1.15], [25, 0, 0.8]] as [number, number, number][]) {
    b.key(root, f, null, [0, y * S, 0], [1, 1, 1], f === 13 ? 'ease' : 'linear');
    if (body >= 0) b.key(body, f, null, null, [1 / Math.sqrt(sq), sq, 1 / Math.sqrt(sq)]);
  }
}

function spin(b: Builder) {
  const root = b.i('root') >= 0 ? b.i('root') : b.arm.bones.findIndex((x) => x.parent < 0);
  for (let s = 0; s <= 4; s++) b.key(root, 1 + s * 12, rot(Y, s * 90), null, [1, 1, 1], 'linear');
}

/**
 * Build a preset action for an armature. Arms are switched to FK (with
 * snapping); IK legs are animated through their foot controls. The armature's
 * current pose is not changed: apply the returned action to see it.
 */
export function makePreset(mesh: Mesh, arm: Armature, id: PresetId): Action {
  if (['walk', 'run', 'idle', 'wave', 'jump'].includes(id)) armsToFK(mesh, arm);
  const b = new Builder(mesh, arm);
  switch (id) {
    case 'walk': cycle(b, { frames: 24, stride: 0.22, lift: 0.07, bob: [-0.02, 0.008], sway: 5, armSwing: 18, elbow: 12, lean: 2 }); return b.action('Walk', 1, 25);
    case 'run': cycle(b, { frames: 16, stride: 0.36, lift: 0.16, bob: [-0.04, 0.03], sway: 7, armSwing: 35, elbow: 80, lean: 10 }); return b.action('Run', 1, 17);
    case 'idle': idle(b); return b.action('Idle', 1, 49);
    case 'wave': wave(b); return b.action('Wave', 1, 37);
    case 'jump': jump(b); return b.action('Jump', 1, 31);
    case 'quadWalk': quadWalk(b); return b.action('Walk', 1, 33);
    case 'quadIdle': quadIdle(b); return b.action('Idle', 1, 33);
    case 'flap': flap(b); return b.action('Flap', 1, 17);
    case 'slither': wave3(b, 24, Y, 14, 5); return b.action('Slither', 1, 25);
    case 'sway': wave3(b, 48, Z, 9, 4); return b.action('Sway', 1, 49);
    case 'bounce': bounce(b); return b.action('Bounce', 1, 25);
    case 'spin': spin(b); return b.action('Spin', 1, 49);
  }
}
