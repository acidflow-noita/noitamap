import contacts from './scene-contact-materials.json';
import { loadOnce } from './load-once';
import type { ScenePixelRuns } from './scene-pixel-runs';
import type { GenerationResult, PixelScene } from './telescope-adapter';
import { latticePitch, type LukkiInput } from './lukki-input';
import type { StaticTerrainMask } from './static-terrain-mask';

const materials = new Set(contacts);
type Mask = Omit<StaticTerrainMask, 'x' | 'y'>;
const cache = new WeakMap<object, Mask>();

// Read the same cleaned material pixels used by the painter. White asks for
// biome fill. A transparent cell or spawn callback leaves the terrain alone.
// A liquid or FORCE AIR replaces a prior wall but cannot support a foot.
export function footholdMask(source: ScenePixelRuns): Mask {
  const { width, height, bytes, encoding } = source;
  const cached = cache.get(bytes);
  if (cached && cached.width === width && cached.height === height) return cached;
  const bits = new Uint8Array(Math.ceil(width * height / 8));
  let airBits: Uint8Array | undefined;
  const runs = encoding === 'runs';
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    let p = end;
    if (runs) { end += view.getUint32(i, true); i += 4; }
    else end++;
    if (!bytes[i + 3]) continue;
    const rgb = bytes[i] << 16 | bytes[i + 1] << 8 | bytes[i + 2];
    const clear = rgb === 66 || materials.has(-rgb);
    if (!clear && rgb !== 0xffffff && !materials.has(rgb)) continue;
    const plane = clear ? airBits ??= new Uint8Array(bits.length) : bits;
    for (; p < end && (p & 7); p++) plane[p >> 3] |= 1 << (p & 7);
    if (p + 8 <= end) { plane.fill(255, p >> 3, end >> 3); p = end & ~7; }
    for (; p < end; p++) plane[p >> 3] |= 1 << (p & 7);
  }
  const mask = { width, height, bits, airBits };
  cache.set(bytes, mask);
  return mask;
}

async function load(key: string, ensurePixelSceneData: typeof import('./scene-inputs').ensurePixelSceneData) {
  const source = await ensurePixelSceneData(key, { art: false });
  const bytes = source?.imgElement;
  if (bytes instanceof Uint8Array || bytes instanceof Uint8ClampedArray) {
    return footholdMask({ width: source.width, height: source.height, clamped: false, encoding: 'rgba',
      bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
  }
}

/** Start in parallel with marker projection. Only send nearby placements
 * and one pair of small, independently owned bit planes per template.
 * Never transfer a view of the shared scene archive. */
export function lukkiScenes(result: GenerationResult, input?: LukkiInput) {
  if (!input?.layers.length || !result.pixelScenesByPW) return;
  const boxes = input.layers.map(({ minX, minY, width, buffer }) => {
    const x = (minX - input.worldCenter) * 512, y = minY * 512 - 7168;
    return { left: x - 144, top: y - 144, right: x + width * 10 + 144,
      bottom: y + (buffer.length / (3 * width) - 4) * 10 + 144 };
  });
  const nearby: PixelScene[] = [];
  const keys = new Set<string>();
  for (const [group, scenes] of Object.entries(result.pixelScenesByPW)) {
    const shift = parseInt(group) * latticePitch(input.worldSize);
    for (const scene of scenes) {
      const { y, height, width } = scene;
      const x = scene.x - shift;
      for (const box of boxes) {
        if (y > box.bottom || y + height < box.top || x > box.right || x + width < box.left) continue;
        nearby.push(scene);
        keys.add(scene.key);
        break;
      }
    }
  }
  return placementMasks(nearby, keys);
}

// All three placement passes consume the same viewer catalogue. Resolve
// the module while the world scans are running, including on first use.
export const loadPlacementPixels = loadOnce(() => import('./prepared-scene-pixels'));

export function placementMasks(nearby: PixelScene[], keys: Set<string>) {
  if (!nearby.length) return;
  return (async () => {
    const { joinScenePixelInputs, preparedSceneRuns } = await loadPlacementPixels();
    const pending = joinScenePixelInputs();
    if (pending) await pending;
    const masks = new Map<string, Mask>();
    const missing: string[] = [];
    for (const key of keys) {
      const record = preparedSceneRuns(key);
      if (record) masks.set(key, footholdMask(record));
      else missing.push(key);
    }
    if (missing.length) {
      const { ensurePixelSceneData } = await import('./scene-inputs');
      await Promise.all(missing.map(async key => {
        const mask = await load(key, ensurePixelSceneData);
        if (mask) masks.set(key, mask);
      }));
    }
    const rooms: StaticTerrainMask[] = [];
    for (const { key, x, y, width, height } of nearby) {
      const mask = masks.get(key);
      if (mask && width === mask.width && height === mask.height) rooms.push({ ...mask, x, y });
    }
    return rooms;
  })();
}
