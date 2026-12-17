import { prepareStaticSceneBits, type StaticTerrainMask } from "./static-terrain-mask";
import { prepareAssetJobs } from "./background-idle";
import { createGenerationCheckpoint } from "./generation-task";

interface Placement {
  key: string;
  x: number;
  y: number;
}
type Rect = { x: number; y: number; width: number; height: number };
interface ScenePixels {
  width: number;
  height: number;
  imgElement?: unknown;
}

type MaskPixels = Omit<StaticTerrainMask, "x" | "y">;
// Telescope publishes pixels after spawn cleanup and replaces the view on
// reload. Key by that immutable view, not by a scene name or seed. Weak keys
// let old masks go when their decoded source pixels are no longer retained.
const preparedMasks = new WeakMap<ArrayBufferView, { byteLength: number; mask: MaskPixels }>();
const mountainMasks = new WeakMap<ArrayBufferView, { byteLength: number; mask: MaskPixels }>();

/** Decode each selected material image once, with bounded concurrency. Output
 * stays in placement order; rooms and later seeds share immutable bit masks. */
export async function loadInstantSceneMasks(
  placements: readonly Placement[],
  load: (key: string) => Promise<ScenePixels | null | undefined>,
  generatedCrops?: (scene: Placement) => readonly Rect[] | undefined,
  prepared?: (key: string) => MaskPixels | undefined,
): Promise<StaticTerrainMask[]> {
  const byKey = new Map<string, MaskPixels>();
  const missing = new Set<string>();
  for (const { key } of placements) {
    if (byKey.has(key) || missing.has(key)) continue;
    const packed = prepared?.(key);
    if (packed) byKey.set(key, packed);
    else missing.add(key);
  }
  const checkpoint = createGenerationCheckpoint();
  if (missing.size) await prepareAssetJobs([...missing], async key => {
    const raw = await load(key);
    if (
      !raw?.imgElement ||
      !ArrayBuffer.isView(raw.imgElement) ||
      raw.width < 2 ||
      raw.height < 2
    )
      return;
    const pixels = raw.imgElement as Uint8Array;
    const mountain = key.startsWith('mountain/');
    const cache = mountain ? mountainMasks : preparedMasks;
    const cached = cache.get(pixels);
    let mask = cached?.mask;
    if (!mask || mask.width !== raw.width || mask.height !== raw.height || cached?.byteLength !== pixels.byteLength) {
      mask = {
        width: raw.width,
        height: raw.height,
        ...await prepareStaticSceneBits(pixels, mountain ? (await import('./mountain-stamp-materials')).mountainStampWrites : undefined, checkpoint),
      };
      cache.set(pixels, { byteLength: pixels.byteLength, mask });
    }
    byKey.set(key, mask);
  });
  const masks: StaticTerrainMask[] = [];
  for (const scene of placements) {
    const mask = byKey.get(scene.key);
    if (!mask) continue;
    const crops = generatedCrops?.(scene);
    if (!crops?.length) {
      masks.push({ x: scene.x, y: scene.y, width: mask.width, height: mask.height,
        bits: mask.bits, airBits: mask.airBits });
      continue;
    }
    // The same Lua template can be captured on one side of a biome boundary
    // and generated on the other. Only change this placement's copy.
    if (crops.some(c => c.x <= scene.x && c.y <= scene.y &&
      c.x + c.width >= scene.x + mask.width && c.y + c.height >= scene.y + mask.height)) continue;
    const bits = mask.bits.slice(), airBits = mask.airBits?.slice();
    for (const crop of crops) {
      const right = Math.min(scene.x + mask.width, crop.x + crop.width);
      const bottom = Math.min(scene.y + mask.height, crop.y + crop.height);
      for (let y = Math.max(scene.y, crop.y); y < bottom; y++) for (let x = Math.max(scene.x, crop.x); x < right; x++) {
        const i = (y - scene.y) * mask.width + x - scene.x;
        const keep = ~(1 << (i & 7));
        bits[i >> 3] &= keep;
        if (airBits) airBits[i >> 3] &= keep;
      }
    }
    masks.push({ x: scene.x, y: scene.y, ...mask, bits, airBits });
  }
  return masks;
}
