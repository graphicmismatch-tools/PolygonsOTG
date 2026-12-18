import { Mesh, MeshJSON } from './mesh';
import * as THREE from 'three';
import { Modifier, EvalContext, evaluate } from './modifiers';
import { V3 } from './vec';
import { ImageDoc, ImageDocMeta } from '../paint/imageDoc';
import { Armature, armatureFromJSON, cloneArmature, constraintKey } from './armature';
import { meshSpaceSkin } from './skin';

export interface Material {
  color: string;
  /** Data URL of an image texture, or null. */
  texture: string | null;
  roughness: number;
  metalness: number;
  /** Id of a paintable image (layered texture) in Scene.images, or null. Takes precedence over `texture`. */
  image?: string | null;
  /** Shadeless display (reference images). */
  unlit?: boolean;
  /** Overall opacity (reference images). */
  opacity?: number;
  /** Cut out texels with alpha below 50% (leaves, fences, sprites). */
  alphaClip?: boolean;
  /** Blend texture alpha smoothly (instead of clipping). */
  blendAlpha?: boolean;
}

export const defaultMaterial = (): Material => ({ color: '#c8ccd4', texture: null, roughness: 0.75, metalness: 0, image: null, unlit: false, opacity: 1 });

let idCounter = 0;
export const newId = () => `o${Date.now().toString(36)}${(idCounter++).toString(36)}`;

export class SceneObject {
  id = newId();
  name: string;
  mesh: Mesh;
  position: V3 = [0, 0, 0];
  rotation: V3 = [0, 0, 0];
  scale: V3 = [1, 1, 1];
  smooth = false;
  visible = true;
  modifiers: Modifier[] = [];
  material: Material = defaultMaterial();
  /** Set for armature objects: `mesh` then holds the bone joints (see core/armature). */
  armature: Armature | null = null;
  /** Viewport display: 'wire' draws edges only (boolean cutters, helpers) and leaves it out of default exports. */
  display: 'solid' | 'wire' = 'solid';

  constructor(name: string, mesh: Mesh) {
    this.name = name;
    this.mesh = mesh;
  }

  toJSON(): SceneObjectJSON {
    return {
      id: this.id, name: this.name, mesh: this.mesh.toJSON(),
      position: [...this.position] as V3, rotation: [...this.rotation] as V3, scale: [...this.scale] as V3,
      smooth: this.smooth, visible: this.visible,
      modifiers: this.modifiers.map((m) => ({ ...m })), material: { ...this.material },
      ...(this.armature ? { armature: cloneArmature(this.armature) } : {}),
      ...(this.display !== 'solid' ? { display: this.display } : {}),
    };
  }

  static fromJSON(j: SceneObjectJSON): SceneObject {
    const o = new SceneObject(j.name, Mesh.fromJSON(j.mesh));
    o.id = j.id ?? newId();
    o.position = [...j.position] as V3;
    o.rotation = [...j.rotation] as V3;
    o.scale = [...j.scale] as V3;
    o.smooth = !!j.smooth;
    o.visible = j.visible !== false;
    o.modifiers = (j.modifiers ?? []).map((m) => ({ ...m }));
    o.material = { ...defaultMaterial(), ...(j.material ?? {}) };
    if (j.armature) o.armature = armatureFromJSON(j.armature);
    if (j.display === 'wire') o.display = 'wire';
    return o;
  }
}

export interface SceneObjectJSON {
  id: string;
  name: string;
  mesh: MeshJSON;
  position: V3;
  rotation: V3;
  scale: V3;
  smooth: boolean;
  visible: boolean;
  modifiers: Modifier[];
  material: Material;
  armature?: Armature;
  display?: 'solid' | 'wire';
}

export interface SceneJSON {
  format: 'polygons-otg';
  version: 1;
  objects: SceneObjectJSON[];
  active: string | null;
  selected: string[];
  /** Paintable images (pixel data is stored separately: IndexedDB for autosave, PNGs in project files). */
  images?: ImageDocMeta[];
}

export class Scene {
  objects: SceneObject[] = [];
  activeId: string | null = null;
  selected = new Set<string>();
  /** Paintable images by id. */
  images = new Map<string, ImageDoc>();

  /** The paintable image of an object's material, if any. */
  imageOf(o: SceneObject | null): ImageDoc | null {
    const id = o?.material.image;
    return id ? this.images.get(id) ?? null : null;
  }

  /** Images used by at least one object. */
  usedImages(): ImageDoc[] {
    const ids = new Set(this.objects.map((o) => o.material.image).filter((x): x is string => !!x));
    return [...this.images.values()].filter((d) => ids.has(d.id));
  }

  get active(): SceneObject | null {
    return this.objects.find((o) => o.id === this.activeId) ?? null;
  }

  byId(id: string) { return this.objects.find((o) => o.id === id) ?? null; }

  add(o: SceneObject, select = true) {
    this.objects.push(o);
    if (select) { this.selected.clear(); this.selected.add(o.id); this.activeId = o.id; }
    return o;
  }

  remove(id: string) {
    this.objects = this.objects.filter((o) => o.id !== id);
    this.selected.delete(id);
    if (this.activeId === id) this.activeId = this.objects.find((o) => this.selected.has(o.id))?.id ?? null;
  }

  uniqueName(base: string) {
    const names = new Set(this.objects.map((o) => o.name));
    if (!names.has(base)) return base;
    for (let i = 1; ; i++) { const n = `${base}.${String(i).padStart(3, '0')}`; if (!names.has(n)) return n; }
  }

  toJSON(): SceneJSON {
    return { format: 'polygons-otg', version: 1, objects: this.objects.map((o) => o.toJSON()), active: this.activeId, selected: [...this.selected], images: this.usedImages().map((d) => d.meta()) };
  }

  /** Load a scene; `layerData` supplies pixels for each image layer id. */
  load(j: SceneJSON, layerData: (layerId: string) => Uint8ClampedArray | null | undefined = () => null) {
    this.objects = j.objects.map((o) => SceneObject.fromJSON(o));
    this.activeId = j.active;
    this.selected = new Set(j.selected ?? []);
    this.images = new Map();
    for (const m of j.images ?? []) { try { this.images.set(m.id, ImageDoc.fromMeta(m, layerData)); } catch { /* skip broken image */ } }
    for (const o of this.objects) if (o.material.image && !this.images.has(o.material.image)) o.material.image = null;
  }
}

/** Object → world matrix (objects have no parenting). */
export function objMatrix(o: SceneObject): THREE.Matrix4 {
  return new THREE.Matrix4().compose(new THREE.Vector3(...o.position), new THREE.Quaternion().setFromEuler(new THREE.Euler(...o.rotation, 'XYZ')), new THREE.Vector3(...o.scale));
}

/** Matrix taking mesh-object local coordinates into an armature object's space. */
export function meshToArmature(meshObj: SceneObject, armObj: SceneObject): THREE.Matrix4 {
  return objMatrix(armObj).invert().multiply(objMatrix(meshObj));
}

/** Context for evaluating `obj`'s modifier stack inside `scene` (armature deformation, boolean operands). */
export function evalContext(scene: Scene, obj: SceneObject, depth = 0): EvalContext {
  return {
    skin: (id) => {
      const a = scene.byId(id);
      if (!a?.armature) return null;
      return meshSpaceSkin(a.mesh, a.armature, meshToArmature(obj, a));
    },
    operand: (id) => {
      const t = scene.byId(id);
      if (!t || t === obj || t.armature) return null;
      // operands can carry their own modifiers (even booleans, a few levels deep; cycles stop there)
      const mods = depth < 3 ? t.modifiers : t.modifiers.filter((m) => m.type !== 'boolean');
      const mesh = mods.some((m) => m.enabled) ? evaluate(t.mesh, mods, evalContext(scene, t, depth + 1)) : t.mesh;
      return { mesh, matrix: objMatrix(obj).invert().multiply(objMatrix(t)) };
    },
  };
}

/** Cache key that changes whenever an armature modifier's result could change. */
export function armatureKey(scene: Scene, obj: SceneObject): string {
  let k = '';
  for (const m of obj.modifiers) {
    if (m.type !== 'armature' || !m.enabled || !m.target) continue;
    const a = scene.byId(m.target);
    if (!a?.armature) { k += '|none'; continue; }
    k += `|${a.mesh.version}|${a.position}|${a.rotation}|${a.scale}|${obj.position}|${obj.rotation}|${obj.scale}|` + a.armature.bones.map((b) => `${b.name}:${b.parent}:${b.roll}:${b.deform}:${b.pose.rot}:${b.pose.loc}:${b.pose.scale}:${constraintKey(b)}`).join(';');
  }
  return k;
}

/** Cache key covering everything outside `obj` its modifier stack reads (armatures, boolean operands). */
export function dependencyKey(scene: Scene, obj: SceneObject, depth = 0): string {
  let k = armatureKey(scene, obj);
  for (const m of obj.modifiers) {
    if (m.type !== 'boolean' || !m.enabled || !m.target) continue;
    const t = scene.byId(m.target);
    if (!t || t === obj || t.armature) { k += '|nob'; continue; }
    k += `|b${t.id}:${t.mesh.version}:${t.position}:${t.rotation}:${t.scale}:${obj.position}:${obj.rotation}:${obj.scale}:${JSON.stringify(t.modifiers)}`;
    if (depth < 3) k += `[${dependencyKey(scene, t, depth + 1)}]`;
  }
  return k;
}
