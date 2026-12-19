import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import * as rig from '../src/core/armature';
import { presetsFor, makePreset } from '../src/core/animPresets';
import { RIG_TEMPLATES, templateBones, buildArmature, generateControls, findLimbs, setLimbIK, removeControls, fitHuman } from '../src/core/rigTemplates';
import { V3 } from '../src/core/vec';

const pos = (m: THREE.Matrix4) => new THREE.Vector3().setFromMatrixPosition(m);
const idx = (arm: rig.Armature, n: string) => arm.bones.findIndex((b) => b.name === n);

/** A crude T-posed humanoid point cloud: torso column, arms along X, two legs. */
function tPoseCloud(H = 2): V3[] {
  const pts: V3[] = [];
  for (let y = 0; y <= 1; y += 0.02) {
    if (y < 0.48) { pts.push([0.09 * H, y * H, 0], [-0.09 * H, y * H, 0]); continue; }
    for (let x = -0.12; x <= 0.12; x += 0.04) pts.push([x * H, y * H, 0.03 * H], [x * H, y * H, -0.03 * H]);
  }
  for (let x = 0.12; x <= 0.5; x += 0.02) pts.push([x * H, 0.8 * H, 0], [-x * H, 0.8 * H, 0]);
  return pts;
}

describe('rig templates', () => {
  for (const t of RIG_TEMPLATES) {
    it(`${t.id} builds a valid, symmetric hierarchy`, () => {
      const { mesh, arm } = buildArmature(templateBones(t.id, { fingers: true }), t.id);
      expect(arm.bones.length).toBeGreaterThan(0);
      expect(mesh.looseEdges.length).toBe(arm.bones.length);
      for (const b of arm.bones) {
        expect(rig.boneLength(mesh, b)).toBeGreaterThan(1e-4);
        if (b.parent >= 0) expect(rig.isAncestor(arm, arm.bones.indexOf(b), b.parent)).toBe(false);
        // every .L has its .R partner at the mirrored spot
        if (b.name.endsWith('.L')) {
          const r = arm.bones[idx(arm, rig.flipName(b.name))];
          expect(r).toBeTruthy();
          expect(mesh.verts[r.head][0]).toBeCloseTo(-mesh.verts[b.head][0]);
        }
      }
      expect(arm.template).toBe(t.id);
    });
  }

  it('human connects chains through shared joints and has fingers on request', () => {
    const { arm } = buildArmature(templateBones('human', { fingers: true }));
    const fore = arm.bones[idx(arm, 'forearm.L')], upper = arm.bones[idx(arm, 'upper_arm.L')];
    expect(fore.head).toBe(upper.tail);
    expect(rig.isConnected(arm, idx(arm, 'forearm.L'))).toBe(true);
    expect(arm.bones.filter((b) => b.name.startsWith('f_index')).length).toBe(6);
    const { arm: plain } = buildArmature(templateBones('human', {}));
    expect(plain.bones.some((b) => b.name.startsWith('f_'))).toBe(false);
  });

  it('fits a T-posed mesh: height, horizontal arms reaching the hands', () => {
    const pts = tPoseCloud(2);
    const f = fitHuman(pts);
    expect(f.H).toBeCloseTo(2, 1);
    expect(Math.abs(f.armDir[1])).toBeLessThan(0.15);
    const bones = templateBones('human', {}, pts);
    const hand = bones.find((b) => b.name === 'hand.L')!;
    expect(hand.tail[0]).toBeGreaterThan(0.85);
    expect(hand.tail[1]).toBeCloseTo(1.6, 0);
    const head = bones.find((b) => b.name === 'head')!;
    expect(head.tail[1]).toBeCloseTo(2, 1);
  });

  it('chains follow the requested segment count', () => {
    expect(templateBones('tentacle', { segments: 9 }).length).toBe(9);
    const sn = templateBones('snake', { segments: 5 });
    expect(sn[sn.length - 1].name).toBe('head');
  });
});

describe('generated controls', () => {
  const human = () => {
    const { mesh, arm } = buildArmature(templateBones('human', {}), 'human');
    const n = generateControls(mesh, arm);
    return { mesh, arm, n };
  };

  it('adds root, IK controls, poles and follow constraints for all limbs', () => {
    const { arm, n } = human();
    expect(n).toBe(4);
    for (const name of ['root', 'hand_ik.L', 'hand_ik.R', 'foot_ik.L', 'foot_ik.R', 'upper_arm_pole.L', 'thigh_pole.R']) expect(idx(arm, name)).toBeGreaterThanOrEqual(0);
    const shin = arm.bones[idx(arm, 'shin.L')];
    expect(shin.ik?.target).toBe(idx(arm, 'foot_ik.L'));
    expect(rig.validIK(arm, idx(arm, 'shin.L'))).toBe(true);
    expect(arm.bones[idx(arm, 'foot.L')].follow?.target).toBe(idx(arm, 'foot_ik.L'));
    expect(arm.bones[idx(arm, 'hips')].parent).toBe(idx(arm, 'root'));
    expect(arm.bones.filter((b) => b.gen).every((b) => !b.deform)).toBe(true);
  });

  it('rest pose is unchanged by the generated constraints', () => {
    const { mesh, arm } = human();
    const ev = rig.evalArmature(mesh, arm);
    ev.skin.forEach((m) => { const e = m.elements; expect(Math.abs(e[0] - 1) + Math.abs(e[5] - 1) + Math.abs(e[10] - 1) + Math.abs(e[12]) + Math.abs(e[13]) + Math.abs(e[14])).toBeLessThan(1e-4); });
  });

  it('regenerating keeps names and bone count', () => {
    const { mesh, arm } = human();
    const names = arm.bones.map((b) => b.name).sort();
    generateControls(mesh, arm);
    expect(arm.bones.map((b) => b.name).sort()).toEqual(names);
  });

  it('moving the foot control moves the foot and keeps its orientation following', () => {
    const { mesh, arm } = human();
    const t = idx(arm, 'foot_ik.L');
    // move the control up and forward in world space (express it in the control's rest frame)
    const rq = new THREE.Quaternion().setFromRotationMatrix(rig.evalArmature(mesh, arm, false).rest[t]);
    const d = new THREE.Vector3(0, 0.3, 0.15).applyQuaternion(rq.invert());
    arm.bones[t].pose.loc = [d.x, d.y, d.z];
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.5);
    arm.bones[t].pose.rot = [q.x, q.y, q.z, q.w];
    const ev = rig.evalArmature(mesh, arm);
    const foot = idx(arm, 'foot.L');
    expect(pos(ev.posed[foot]).distanceTo(pos(ev.posed[t]))).toBeLessThan(0.02);
    const qa = new THREE.Quaternion().setFromRotationMatrix(ev.posed[foot]);
    const qb = new THREE.Quaternion().setFromRotationMatrix(ev.posed[t]);
    expect(Math.abs(qa.dot(qb))).toBeGreaterThan(0.999);
  });

  it('IK → FK → IK switching keeps the pose', () => {
    const { mesh, arm } = human();
    const t = idx(arm, 'hand_ik.L');
    arm.bones[t].pose.loc = [0.1, -0.15, 0.2];
    const limb = findLimbs(arm).find((l) => arm.bones[l.upper].name === 'upper_arm.L')!;
    const hand = idx(arm, 'hand.L');
    const before = pos(rig.evalArmature(mesh, arm).posed[idx(arm, 'forearm.L')]).clone();
    const handBefore = pos(rig.evalArmature(mesh, arm).posed[hand]).clone();
    setLimbIK(mesh, arm, limb, false);
    expect(arm.bones[limb.lower].ik!.enabled).toBe(false);
    const ev1 = rig.evalArmature(mesh, arm);
    expect(pos(ev1.posed[idx(arm, 'forearm.L')]).distanceTo(before)).toBeLessThan(1e-3);
    expect(pos(ev1.posed[hand]).distanceTo(handBefore)).toBeLessThan(1e-3);
    // pose the FK arm, then switch back to IK: the hand must stay where FK put it
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.4);
    arm.bones[limb.upper].pose.rot = [q.x, q.y, q.z, q.w];
    const fkHand = pos(rig.evalArmature(mesh, arm).posed[hand]).clone();
    setLimbIK(mesh, arm, { ...limb, ik: false }, true);
    const ev2 = rig.evalArmature(mesh, arm);
    expect(pos(ev2.posed[hand]).distanceTo(fkHand)).toBeLessThan(0.01);
  });

  it('remove controls restores a plain deform rig', () => {
    const { mesh, arm } = human();
    removeControls(mesh, arm);
    expect(arm.bones.some((b) => b.gen || b.ik || b.follow)).toBe(false);
    expect(arm.bones.length).toBe(buildArmature(templateBones('human', {})).arm.bones.length);
  });
});

describe('pose mirroring', () => {
  it('a flipped pose on the partner bone mirrors world positions', () => {
    const { mesh, arm } = buildArmature(templateBones('human', {}));
    const l = idx(arm, 'upper_arm.L'), r = idx(arm, 'upper_arm.R');
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.3, 0.5, -0.4));
    arm.bones[l].pose = { rot: [q.x, q.y, q.z, q.w], loc: [0.02, 0.01, 0.03], scale: [1, 1, 1] };
    arm.bones[r].pose = rig.flipPose(arm.bones[l].pose);
    const ev = rig.evalArmature(mesh, arm);
    const fl = idx(arm, 'forearm.L'), fr = idx(arm, 'forearm.R');
    const a = pos(ev.posed[fl]), b = pos(ev.posed[fr]);
    expect(b.x).toBeCloseTo(-a.x, 4);
    expect(b.y).toBeCloseTo(a.y, 4);
    expect(b.z).toBeCloseTo(a.z, 4);
    expect(rig.mirrorBone(arm, l)).toBe(r);
    expect(rig.mirrorBone(arm, idx(arm, 'spine'))).toBe(idx(arm, 'spine'));
  });
});

describe('animation presets', () => {
  const rigOf = (t: Parameters<typeof templateBones>[0], gen = true) => {
    const { mesh, arm } = buildArmature(templateBones(t, {}), t);
    if (gen) generateControls(mesh, arm);
    return { mesh, arm };
  };

  it('lists presets that fit the template', () => {
    expect(presetsFor(rigOf('human').arm).map((p) => p.id)).toEqual(expect.arrayContaining(['walk', 'run', 'idle', 'wave', 'jump']));
    expect(presetsFor(rigOf('quadruped').arm).map((p) => p.id)).toContain('quadWalk');
    expect(presetsFor(rigOf('bird').arm).map((p) => p.id)).toContain('flap');
    expect(presetsFor(rigOf('snake').arm).map((p) => p.id)).toContain('slither');
  });

  for (const t of RIG_TEMPLATES) {
    for (const gen of [true, false]) {
      it(`${t.id}${gen ? ' (controls)' : ' (FK)'}: every preset evaluates to finite poses`, () => {
        const { mesh, arm } = rigOf(t.id, gen);
        for (const p of presetsFor(arm)) {
          const act = makePreset(mesh, arm, p.id);
          expect(Object.keys(act.tracks).length).toBeGreaterThan(0);
          for (let f = act.start; f <= act.end; f += 3) {
            rig.applyAction(arm, act, f);
            const ev = rig.evalArmature(mesh, arm);
            for (const m of ev.posed) expect(m.elements.every(Number.isFinite)).toBe(true);
          }
          for (const b of arm.bones) b.pose = rig.identityPose();
        }
      });
    }
  }

  it('walk loops and moves the feet in opposite phase', () => {
    const { mesh, arm } = rigOf('human');
    const act = makePreset(mesh, arm, 'walk');
    const footZ = (f: number, n: string) => { rig.applyAction(arm, act, f); return pos(rig.evalArmature(mesh, arm).posed[idx(arm, n)]).z; };
    const l1 = footZ(1, 'foot.L'), r1 = footZ(1, 'foot.R');
    expect(l1 - r1).toBeGreaterThan(0.2);
    expect(footZ(13, 'foot.L') - footZ(13, 'foot.R')).toBeLessThan(-0.2);
    expect(footZ(25, 'foot.L')).toBeCloseTo(l1, 5);
    // arms went to FK for hand-animated swinging
    expect(findLimbs(arm).filter((l) => l.kind === 'arm').every((l) => !l.ik)).toBe(true);
  });

  it('idle relaxes T-posed arms downward', () => {
    const { mesh, arm } = buildArmature(templateBones('human', {}, tPoseCloud(2)), 'human');
    const act = makePreset(mesh, arm, 'idle');
    rig.applyAction(arm, act, 1);
    const ev = rig.evalArmature(mesh, arm);
    const hand = pos(ev.posed[idx(arm, 'hand.L')]), sh = pos(ev.posed[idx(arm, 'upper_arm.L')]);
    expect(hand.y).toBeLessThan(sh.y - 0.4);
  });
});
