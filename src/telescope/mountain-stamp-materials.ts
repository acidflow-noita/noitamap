import { WANG_COLOR_TO_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { engineBiomeForColor, selectComponentForCell, computeMaterialNoiseDensity } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { resolveCellFull } from 'noita-telescope-full-pixels/engine_resolve/chunk_wobble.js';
import { K, lookupCoord, setTopo2WorldOffX, wangLookup } from 'noita-telescope-full-pixels/engine_resolve/topo2_resolve.js';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import type { GenerationResult } from './telescope-adapter';
import type { ScenePixels } from './terrain-scenes';
import { createWorldWangGrid } from './world-material-sampler';

type World = Pick<GenerationResult, 'biomeData' | 'worldSize' | 'tileLayers'>;
type Rect = { x: number; y: number; width: number; height: number };
const materialIds = new Map<number, number>(WANG_COLOR_TO_ID);
const materialColors = new Map<number, number>(WANG_COLOR_TO_ID.map(([rgb, id]: number[]) => [id, rgb]));
type WangGrid = ReturnType<typeof createWorldWangGrid>['grid'];
const grids = new WeakMap<World, Map<number, WangGrid>>();

function gridFor(world: World, color: number) {
  let byBiome = grids.get(world);
  if (!byBiome) grids.set(world, byBiome = new Map());
  let grid = byBiome.get(color);
  if (!grid) {
    const layers = world.tileLayers.filter(layer => (GENERATOR_CONFIG[layer.biomeName]?.color & 0xffffff) === color);
    grid = createWorldWangGrid(layers, world.worldSize, world.biomeData.pixels.length / world.worldSize).grid;
    byBiome.set(color, grid);
  }
  return grid;
}

/** LoadPixelScene decodes palette misses as coverage at 0x87082c. Its scene
 * writer at 0x88099c only attempts to place a cell above half coverage. */
function stampCoverage(rgb: number) {
  return ((rgb >>> 8 & 255) + 2 * (rgb & 255)) / (3 * 255);
}

export function mountainStampWrites(rgb: number) {
  return materialIds.has(rgb) || stampCoverage(rgb) > 0.5;
}

type StampSize = Pick<ScenePixels, 'width' | 'height'>;
function stampBiome(world: World, source: StampSize, origin: { x: number; y: number }) {
  const { worldSize, biomeData } = world;
  const map = { w: worldSize, colorAt: (x: number, y: number) => biomeData.pixels[y * worldSize + x] & 0xffffff };
  // The game selects the biome for the whole stamp at its original center,
  // including when only the portion inside an adjoining chunk needs repair.
  return resolveCellFull(map, origin.x + (source.width >> 1), origin.y + (source.height >> 1),
    (color: number) => engineBiomeForColor(color)?.noiseBiomeEdges !== false).color;
}

/** A worker needs every layer for the biomes at these exact centers,
 * including the uncut Wang neighborhoods, but no data from other biomes. */
export function entranceLayersFor(world: World, parts: { source: StampSize; origin: { x: number; y: number } }[]) {
  const colors = new Set(parts.map(part => stampBiome(world, part.source, part.origin)));
  return world.tileLayers.filter(layer => colors.has(GENERATOR_CONFIG[layer.biomeName]?.color & 0xffffff));
}

/** Resolve the clipped part of one material template in its original world
 * frame. Both the texture painter and edge pass then see explicit materials. */
export function resolveMountainStamp(world: World, source: ScenePixels, origin: { x: number; y: number }, clip: Rect) {
  const { worldSize } = world;
  const color = stampBiome(world, source, origin);
  const biome = engineBiomeForColor(color);
  const out = new Uint8ClampedArray(source.data.length);
  let grid: WangGrid | undefined;
  const previous = K.worldOffX;
  setTopo2WorldOffX(worldSize * 256);
  try {
    for (let y = clip.y; y < clip.y + clip.height; y++) {
      let i = ((y - origin.y) * source.width + clip.x - origin.x) * 4;
      for (let x = clip.x; x < clip.x + clip.width; x++, i += 4) {
        if (!source.data[i + 3]) continue;
        let rgb = source.data[i] << 16 | source.data[i + 1] << 8 | source.data[i + 2];
        if (!materialIds.has(rgb)) {
          const coverage = stampCoverage(rgb);
          if (coverage <= 0.5 || !biome) continue;
          grid ??= gridFor(world, color);
          const [sx, sy] = lookupCoord(1, x, y);
          let id = wangLookup(grid, sx, sy);
          if (id <= 0) id = selectComponentForCell(biome, x, y, computeMaterialNoiseDensity(x, y, coverage));
          const resolved = materialColors.get(id);
          if (id <= 0 || resolved === undefined) continue;
          rgb = resolved;
        }
        out[i] = rgb >>> 16;
        out[i + 1] = (rgb >>> 8) & 255;
        out[i + 2] = rgb & 255;
        out[i + 3] = 255;
      }
    }
  } finally {
    setTopo2WorldOffX(previous);
  }
  return out;
}

// For an immutable stamp at a fixed position, lookupCoord and the nearest
// sample chosen by wangLookup are independent of the seed. Only the current
// world's material at each of those sample coordinates must be read again.
// Keep these plans inside the two desktop painters, never in the saved map.
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const unresolved = 1; // Transparent is 0. Written RGBA cells always have alpha 255.
const rgba = (rgb: number) => (0xff000000 | (rgb >>> 16) | (rgb & 0xff00) | ((rgb & 255) << 16)) >>> 0;
function materialPixel(id: number) {
  const rgb = materialColors.get(id);
  return id <= 0 || rgb === undefined ? 0 : rgba(rgb);
}

type StampPlan = {
  source: ScenePixels; pixels: Uint32Array; slots: Uint16Array; samples: Int16Array; bytes: number;
};
type Origin = { x: number; y: number };

function compileStamp(source: ScenePixels, origin: Origin, clip: Rect, width: number, hasBiome: boolean): StampPlan | undefined {
  const cells = clip.width * clip.height;
  const pixels = new Uint32Array(cells), slots = new Uint16Array(cells);
  const offsets = new Map<number, number>(), pairs: number[] = [];
  // Use the engine's exact float32 tie-breaking. Its nearest-cell lookup
  // calls mval once. Keep coordinates signed for both parallel worlds.
  let index = 0;
  const capture = { mval(x: number, y: number) {
    if (x !== (x << 16 >> 16) || y !== (y << 16 >> 16)) { index = -1; return 0; }
    const key = (y << 16) | (x & 65535);
    let slot = offsets.get(key);
    if (slot === undefined) {
      slot = offsets.size + 1;
      offsets.set(key, slot);
      pairs.push(x, y);
    }
    index = slot;
    return 1;
  } };
  const previous = K.worldOffX;
  setTopo2WorldOffX(width * 256);
  try {
    let at = 0;
    for (let y = clip.y; y < clip.y + clip.height; ++y) {
      let src = ((y - origin.y) * source.width + clip.x - origin.x) * 4;
      for (let x = clip.x; x < clip.x + clip.width; ++x, ++at, src += 4) {
        if (!source.data[src + 3]) continue;
        const rgb = source.data[src] << 16 | source.data[src + 1] << 8 | source.data[src + 2];
        if (materialIds.has(rgb)) pixels[at] = rgba(rgb);
        else if (hasBiome && stampCoverage(rgb) > .5) {
          const [sx, sy] = lookupCoord(1, x, y);
          index = 0;
          wangLookup(capture, sx, sy);
          if (index <= 0 || index > 65535) return;
          slots[at] = index;
          pixels[at] = unresolved;
        }
      }
    }
  } finally {
    setTopo2WorldOffX(previous);
  }
  const samples = Int16Array.from(pairs);
  return { source, pixels, slots, samples, bytes: pixels.byteLength + slots.byteLength + samples.byteLength };
}

/** Cache geometry and the noise-only branch. Never cache seeded coverage,
 * the incoming world, or a rendered tile. Returned arrays have a single owner. */
export class MountainStampPlans {
  private readonly plans = new Map<string, StampPlan>();
  private retained = 0;
  constructor(private readonly limit = 8 * 1024 * 1024) {}
  get bytes() { return this.retained; }

  resolve(world: World, source: ScenePixels, name: string, origin: Origin, clip: Rect) {
    const { x, y, width, height } = clip;
    if (!littleEndian || ![x, y, width, height, origin.x, origin.y].every(Number.isSafeInteger) ||
        width < 1 || height < 1 || width > 512 || height > 512 ||
        x < origin.x || y < origin.y || x + width > origin.x + source.width || y + height > origin.y + source.height)
      return resolveMountainStamp(world, source, origin, clip);
    const color = stampBiome(world, source, origin), biome = engineBiomeForColor(color);
    const key = [name, world.worldSize, color, origin.x, origin.y, x, y, width, height].join('/');
    let plan = this.plans.get(key);
    if (plan) {
      this.plans.delete(key);
      this.retained -= plan.bytes;
      if (plan.source !== source) plan = undefined;
    }
    plan ??= compileStamp(source, origin, clip, world.worldSize, !!biome);
    if (!plan) return resolveMountainStamp(world, source, origin, clip);
    if (plan.bytes <= this.limit) {
      while (this.retained + plan.bytes > this.limit) {
        const oldest = this.plans.keys().next().value!;
        this.retained -= this.plans.get(oldest)!.bytes;
        this.plans.delete(oldest);
      }
      this.plans.set(key, plan);
      this.retained += plan.bytes;
    }

    const { pixels, slots, samples } = plan;
    const palette = new Uint32Array(1 + samples.length / 2);
    if (samples.length) {
      const grid = gridFor(world, color);
      for (let i = 0; i < samples.length; i += 2) {
        const id = (grid.mval(samples[i], samples[i + 1]) & 0xffff) - 1;
        palette[(i >> 1) + 1] = id > 0 ? materialPixel(id) : unresolved;
      }
    }
    const output = new Uint8ClampedArray(source.data.length), words = new Uint32Array(output.buffer);
    let at = 0;
    for (let dy = 0; dy < height; ++dy) {
      let dst = (y - origin.y + dy) * source.width + x - origin.x;
      for (let dx = 0; dx < width; ++dx, ++at, ++dst) {
        const slot = slots[at];
        if (!slot) { words[dst] = pixels[at]; continue; }
        if (palette[slot] !== unresolved) { words[dst] = palette[slot]; continue; }
        // Some cells only need the density fallback on a later seed. The
        // value depends on the stamp's RGB, absolute position and biome.
        if (pixels[at] === unresolved) {
          const src = dst * 4;
          const coverage = stampCoverage(source.data[src + 1] << 8 | source.data[src + 2]);
          pixels[at] = materialPixel(selectComponentForCell(biome, x + dx, y + dy,
            computeMaterialNoiseDensity(x + dx, y + dy, coverage)));
        }
        words[dst] = pixels[at];
      }
    }
    return output;
  }
}
