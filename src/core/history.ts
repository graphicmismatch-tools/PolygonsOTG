import { Scene, SceneObject } from './scene';
import { V3 } from './vec';
import { cloneArmature } from './armature';

/**
 * Snapshot-based undo. Low/medium poly meshes are small enough that a full
 * clone per step is cheap and far more robust than per-operation inverses.
 */
interface Snapshot {
  kind?: 'snapshot';
  label: string;
  objects: { obj: SceneObject; data: ReturnType<typeof snapObject> }[];
  order: string[];
  active: string | null;
  selected: string[];
  mode: string;
}

/** An undo step that knows how to undo / redo itself (e.g. a paint stroke patch). */
export interface CustomEntry {
  kind: 'custom';
  label: string;
  undo(): void;
  redo(): void;
  /** Approximate memory held by this entry. */
  bytes: number;
}

type Entry = Snapshot | CustomEntry;

/** Cap on memory held by custom (paint) undo steps. */
const CUSTOM_BUDGET = 160 * 1024 * 1024;

function snapObject(o: SceneObject) {
  return {
    id: o.id, name: o.name, mesh: o.mesh.clone(),
    position: [...o.position] as V3, rotation: [...o.rotation] as V3, scale: [...o.scale] as V3,
    smooth: o.smooth, visible: o.visible, display: o.display,
    modifiers: o.modifiers.map((m) => ({ ...m })),
    material: { ...o.material },
    armature: o.armature ? cloneArmature(o.armature) : null,
  };
}

export class History {
  private undoStack: Entry[] = [];
  private redoStack: Entry[] = [];
  limit = 60;
  onChange: () => void = () => {};

  constructor(private scene: Scene, private getMode: () => string) {}

  private take(label: string): Snapshot {
    return {
      label,
      objects: this.scene.objects.map((o) => ({ obj: o, data: snapObject(o) })),
      order: this.scene.objects.map((o) => o.id),
      active: this.scene.activeId,
      selected: [...this.scene.selected],
      mode: this.getMode(),
    };
  }

  /** Call BEFORE mutating the scene. */
  push(label: string) {
    this.undoStack.push(this.take(label));
    this.redoStack = [];
    this.trim();
    this.onChange();
  }

  /** Record a step that undoes / redoes itself (already applied). */
  pushCustom(e: Omit<CustomEntry, 'kind'>) {
    this.undoStack.push({ kind: 'custom', ...e });
    this.redoStack = [];
    this.trim();
    this.onChange();
  }

  private trim() {
    while (this.undoStack.length > this.limit) this.undoStack.shift();
    let bytes = 0;
    for (const e of this.undoStack) if (e.kind === 'custom') bytes += e.bytes;
    while (bytes > CUSTOM_BUDGET && this.undoStack.length > 1) {
      const e = this.undoStack.shift()!;
      if (e.kind === 'custom') bytes -= e.bytes;
    }
  }

  /** Drop the most recent snapshot (e.g. an operation that was cancelled). */
  cancelLast() { this.undoStack.pop(); this.onChange(); }

  private restore(s: Snapshot) {
    this.scene.objects = s.objects.map(({ obj, data }) => {
      obj.name = data.name;
      obj.mesh = data.mesh.clone();
      obj.position = [...data.position] as V3;
      obj.rotation = [...data.rotation] as V3;
      obj.scale = [...data.scale] as V3;
      obj.smooth = data.smooth;
      obj.visible = data.visible;
      obj.display = data.display;
      obj.modifiers = data.modifiers.map((m) => ({ ...m }));
      obj.material = { ...data.material };
      obj.armature = data.armature ? cloneArmature(data.armature) : null;
      return obj;
    });
    this.scene.activeId = s.active;
    this.scene.selected = new Set(s.selected);
  }

  undo(): { label: string } | null {
    const s = this.undoStack.pop();
    if (!s) return null;
    if (s.kind === 'custom') { s.undo(); this.redoStack.push(s); this.onChange(); return s; }
    this.redoStack.push(this.take(s.label));
    this.restore(s);
    this.onChange();
    return s;
  }

  redo(): { label: string } | null {
    const s = this.redoStack.pop();
    if (!s) return null;
    if (s.kind === 'custom') { s.redo(); this.undoStack.push(s); this.onChange(); return s; }
    this.undoStack.push(this.take(s.label));
    this.restore(s);
    this.onChange();
    return s;
  }

  clear() { this.undoStack = []; this.redoStack = []; this.onChange(); }
  get canUndo() { return this.undoStack.length > 0; }
  get canRedo() { return this.redoStack.length > 0; }
  get undoLabel() { return this.undoStack[this.undoStack.length - 1]?.label ?? ''; }
}
