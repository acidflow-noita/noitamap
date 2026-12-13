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

function stampBiome(world: World, source: ScenePixels, origin: { x: number; y: number }) {
  const { worldSize, biomeData } = world;
  const map = { w: worldSize, colorAt: (x: number, y: number) => biomeData.pixels[y * worldSize + x] & 0xffffff };
  // The game selects the biome for the whole stamp at its original center,
  // including when only the portion inside an adjoining chunk needs repair.
  return resolveCellFull(map, origin.x + (source.width >> 1), origin.y + (source.height >> 1),
    (color: number) => engineBiomeForColor(color)?.noiseBiomeEdges !== false).color;
}

/** A worker needs every layer for the biomes at these exact centers,
 * including the uncut Wang neighborhoods, but no data from other biomes. */
export function entranceLayersFor(world: World, parts: { source: ScenePixels; origin: { x: number; y: number } }[]) {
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
