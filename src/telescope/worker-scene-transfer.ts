import type { PixelScene } from './telescope-adapter';

// These generator fields are optional on the viewer's scene type.
interface WorkerScene extends PixelScene {
  type?: string;
  biome?: string;
  material?: unknown;
  backgroundArt?: unknown;
}

// Per-world scans repeat a few hundred immutable scene descriptions thousands
// of times. Share only scalar fields on the wire. Locations remain distinct,
// including fractional positions and signed zero.
interface PackedWorkerScenes {
  count: number;
  templates: WorkerScene[];
  sites: Float64Array;
}

const randomFields = ['key', 'backgroundArt', 'name', 'width', 'height', 'x', 'y', 'material', 'type', 'variantKey', 'biome'];
const fixedFields = ['key', 'variantKey', 'name', 'backgroundArt', 'width', 'height', 'x', 'y', 'material', 'type', 'biome'];

/** The viewer owns the native pixels. Keep unusual records and their graph
 * references on the existing structured-clone path without the image handle. */
export function slimWorkerScene(scene: PixelScene) {
  if (!scene) return scene;
  const { imgElement: _drop, ...rest } = scene;
  return rest;
}

// The two constructors insert fields in different orders. The last biome
// field is optional, and absence is different from an explicit undefined.
function sceneShape(scene: WorkerScene): number {
  if (!scene || scene.type !== 'pixel_scene' || scene.backgroundArt !== null || scene.material !== null ||
      typeof scene.key !== 'string' || typeof scene.name !== 'string' || typeof scene.variantKey !== 'string' ||
      typeof scene.x !== 'number' || typeof scene.y !== 'number' ||
      typeof scene.width !== 'number' || typeof scene.height !== 'number' ||
      (scene.biome !== undefined && typeof scene.biome !== 'string') ||
      Object.getPrototypeOf(scene) !== Object.prototype) return 0;
  const keys = Object.keys(scene);
  if (keys.length !== 10 && keys.length !== 11) return 0;
  const expected = keys[1] === 'variantKey' ? fixedFields : randomFields;
  for (let i = 0; i < keys.length; i++) if (keys[i] !== expected[i]) return 0;
  return keys.length + (expected === fixedFields ? 2 : 0);
}

export function packWorkerScenes(scenes: WorkerScene[]) {
  if (scenes.length < 128) return;
  const sites = new Float64Array(scenes.length * 3);
  const templates: WorkerScene[] = [], shapes: number[] = [], raw: ReturnType<typeof slimWorkerScene>[] = [];
  const byKey = new Map<string, number[]>();
  for (let i = 0; i < scenes.length; i++) {
    const scene = scenes[i], shape = sceneShape(scene);
    // Zero marks the next ordinary row, including remaps and future fields.
    if (!shape) {
      raw.push(slimWorkerScene(scene));
      continue;
    }
    let matches = byKey.get(scene.key);
    if (!matches) byKey.set(scene.key, matches = []);
    let slot = -1;
    for (const index of matches) {
      const t = templates[index];
      if (shape === shapes[index] && t.biome === scene.biome && t.variantKey === scene.variantKey &&
          t.name === scene.name && Object.is(t.width, scene.width) && Object.is(t.height, scene.height)) {
        slot = index;
        break;
      }
    }
    if (slot < 0) {
      // Keep lookup time bounded for unexpected high-cardinality variants.
      if (matches.length >= 64) return;
      slot = templates.push(scene) - 1;
      matches.push(slot);
      shapes.push(shape);
    }
    sites[i * 3] = slot + 1;
    sites[i * 3 + 1] = scene.x;
    sites[i * 3 + 2] = scene.y;
  }
  if (raw.length + templates.length > scenes.length / 2) return;
  return { raw, packed: { count: scenes.length, templates, sites } };
}

export function unpackWorkerScenes(raw: unknown[], { count, templates, sites }: PackedWorkerScenes) {
  if (!Array.isArray(templates) || !(sites instanceof Float64Array) || sites.length % 3 || count !== sites.length / 3 ||
      !templates.length || !templates.every(sceneShape)) return;
  const scenes = new Array(count);
  let next = 0;
  for (let i = 0; i < scenes.length; i++) {
    const slot = sites[i * 3];
    if (!Number.isInteger(slot) || slot < 0 || slot > templates.length) return;
    if (slot === 0) {
      if (next >= raw.length) return;
      scenes[i] = raw[next++];
    } else {
      const template = templates[slot - 1];
      if (!template) return;
      scenes[i] = { ...template, x: sites[i * 3 + 1], y: sites[i * 3 + 2] };
    }
  }
  if (next === raw.length) return scenes;
}
