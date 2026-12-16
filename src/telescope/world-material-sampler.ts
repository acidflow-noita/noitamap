import type { GenerationResult, TileLayer } from './telescope-adapter';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { buildEngineLattice } from 'noita-telescope-full-pixels/engine_resolve/lattice_builder.js';
import { createMaterialField } from 'noita-telescope-full-pixels/engine_resolve/material_field.js';
import { resolveCellFull } from 'noita-telescope-full-pixels/engine_resolve/chunk_wobble.js';
import { engineBiomeForColor, selectComponentForCell } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { WANG_PARAMS_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { computeMaterialNoiseDensity, DEFAULT_PARAMS, K, resolvePixel, setTopo2WorldOffX } from 'noita-telescope-full-pixels/engine_resolve/topo2_resolve.js';
import { BIOME_FILL, uniformBlocks, verticalMaterialSampler } from './plane-material-field';
import { WORLD_HEIGHT, WORLD_TOP } from './terrain-metadata';
import { pairOffset, type MaterialPairs } from './terrain-upload-codec';

type SeedTerrain = Pick<GenerationResult, 'tileLayers' | 'biomeData' | 'worldSize' | 'seed'>;
export interface WorldMaterialLattice {
  GW: number; GH: number; cov: Float32Array; mat: Uint16Array; chunkCovered: Uint8Array;
}
export type SampledLattice = WorldMaterialLattice | (Omit<WorldMaterialLattice, 'cov' | 'mat'> & { pairs: MaterialPairs });
type WangLayer = TileLayer & {
  minX: number; minY: number; mapH: number;
  validChunks?: ReadonlySet<string>;
  chunkBasePos?: { x: number; y: number };
};
const params = WANG_PARAMS_BY_ID.map(([scale, threshold, type]: number[]) => ({ scale, threshold, type }));
const wangParams = (id: number) => params[id] ?? DEFAULT_PARAMS;
const hasEdgeNoise = (color: number) => engineBiomeForColor(color)?.noiseBiomeEdges !== false;
const wrap = (n: number, size: number) => n < 0 || n >= size ? ((n % size) + size) % size : n;
const gridStart = (chunk: number) => Math.trunc(chunk * 512 / 10);

/** Build just one chunk through the standard Wang lattice builder. At 1:10
 * resolution, five 512px chunks occupy exactly 256 sample columns/rows. Keep
 * this phase when rebasing so that even the 52-column chunks are identical.
 * The source region is intact: majority smoothing still sees all its neighbours. */
function latticeChunk(layers: WangLayer[], cx: number, cy: number) {
  const col = cx % 5, row = cy % 5;
  const originX = gridStart(cx - col), originY = gridStart(cy - row);
  const key = cx + ',' + cy, localKey = col + ',' + row;
  const claimed = [];
  for (const layer of layers) {
    const startX = layer.chunkBasePos?.x ?? layer.minX;
    const startY = layer.chunkBasePos?.y ?? layer.minY;
    const owns = layer.validChunks ? layer.validChunks.has(key) :
      cx >= startX && cx < startX + Math.max(1, Math.ceil(layer.w / 512)) &&
      cy >= startY && cy < startY + Math.max(1, Math.ceil(layer.h / 512));
    if (owns) claimed.push({ ...layer, validChunks: [localKey],
      minX: (gridStart(layer.minX) - originX) * 10 / 512,
      minY: (gridStart(layer.minY) - originY) * 10 / 512 });
  }
  const lattice = buildEngineLattice(claimed, GENERATOR_CONFIG, col + 1, row + 1);
  // The prefix only establishes the engine's fractional sampling phase.
  // Retain the requested 51/52-sample block when panning across the world.
  const left = gridStart(cx), top = gridStart(cy);
  const width = gridStart(cx + 1) - left, height = gridStart(cy + 1) - top;
  const cov = new Float32Array(width * height), mat = new Uint16Array(width * height);
  for (let i = 0; i < height; i++) {
    const start = (top - originY + i) * lattice.GW + left - originX;
    cov.set(lattice.cov.subarray(start, start + width), i * width);
    mat.set(lattice.mat.subarray(start, start + width), i * width);
  }
  return { originX: left, originY: top, width, cov, mat,
    covered: !!lattice.chunkCovered[row * (col + 1) + col] };
}

/** Build Wang samples on demand, retaining the phase of the full world lattice. */
export function createWorldWangGrid(tileLayers: TileLayer[], worldSize: number, height: number) {
  const widthSamples = gridStart(worldSize), heightSamples = gridStart(height);
  const layers = tileLayers.filter(layer => layer.buffer) as WangLayer[];
  const chunks = new Map<number, ReturnType<typeof latticeChunk>>();
  function chunk(cx: number, cy: number) {
    const key = cy * worldSize + cx;
    let page = chunks.get(key);
    if (!page) {
      page = latticeChunk(layers, cx, cy); chunks.set(key, page);
      if (chunks.size > 128) chunks.delete(chunks.keys().next().value!);
    }
    return page;
  }
  function sample(x: number, y: number, plane: 'cov' | 'mat') {
    const i = wrap(x, widthSamples), j = wrap(y, heightSamples);
    // Inverse of trunc(chunk*512/10), including the 51/52 sample alternation.
    const page = chunk(Math.floor(((i + 1) * 10 - 1) / 512), Math.floor(((j + 1) * 10 - 1) / 512));
    return page[plane][(j - page.originY) * page.width + i - page.originX];
  }
  const grid = { cval: (x: number, y: number) => sample(x, y, 'cov'), mval: (x: number, y: number) => sample(x, y, 'mat') };
  return { grid, chunk };
}

export function latticeSamples(lattice: SampledLattice) {
  const { GW, GH } = lattice;
  if ('pairs' in lattice) {
    const { pairs } = lattice;
    const offset = (x: number, y: number) => {
      const col = wrap(x, GW);
      return pairOffset(pairs, col, wrap(y, GH) * GW + col);
    };
    return {
      cval: (x: number, y: number) => pairs.data[offset(x, y)],
      mval: (x: number, y: number) => pairs.data[offset(x, y) + pairs.width],
    };
  }
  const position = (x: number, y: number) => wrap(y, GH) * GW + wrap(x, GW);
  return {
    cval: (x: number, y: number) => lattice.cov[position(x, y)],
    mval: (x: number, y: number) => lattice.mat[position(x, y)],
  };
}

/** Resolve the native material underneath placed scenes without allocating
 * the full world lattice. Parallel worlds retain their absolute noise phase. */
export function createWorldMaterialSampler({ tileLayers, biomeData, worldSize, seed }: SeedTerrain, prepared?: SampledLattice, classifyUniform = false) {
  const height = biomeData.pixels.length / worldSize;
  // The interactive renderer already generated the global lattice. Scene edges
  // can read those exact same materials in any PW without cooking a Wang chunk.
  const fallback = prepared ? undefined : createWorldWangGrid(tileLayers, worldSize, height);
  const grid = prepared ? latticeSamples(prepared) : fallback!.grid;
  const covered = prepared ? (x: number, y: number) => prepared.chunkCovered[y * worldSize + x]
    : (x: number, y: number) => fallback!.chunk(x, y).covered;
  return createWorldGridSampler({ biomeData, worldSize, seed }, grid, covered, classifyUniform);
}

export function createWorldGridSampler({ biomeData, worldSize, seed }: Omit<SeedTerrain, 'tileLayers'>,
  grid: { cval(x: number, y: number): number; mval(x: number, y: number): number },
  covered: (x: number, y: number) => boolean | number, classifyUniform = false) {
  const height = biomeData.pixels.length / worldSize;
  const map = { w: worldSize, colorAt: (x: number, y: number) => biomeData.pixels[y * worldSize + x] & 0xffffff };
  const cell = { cx: 0, cy: 0, color: 0 };
  // Procedural mountain/surface cells do not use Wang coverage.
  const lattice = { GW: 0, GH: 0, cov: [], mat: [], chunkCovered: new Uint8Array(0) };
  // Telescope keeps this offset at module scope. The live overlay may yield
  // between rows while a map of a different width prepares its own resolver.
  const center = worldSize * 256, previous = K.worldOffX;
  let surface: ReturnType<typeof createMaterialField>;
  try { surface = createMaterialField([], biomeData, {}, worldSize, seed, { lattice }); }
  finally { setTopo2WorldOffX(previous); }
  const uniform = classifyUniform ? uniformBlocks(grid) : undefined;
  const vertical = new Map<number, (x: number, y: number) => number>();
  function at(x: number, y: number): number {
    const plane = Math.floor((y - WORLD_TOP) / WORLD_HEIGHT);
    if (plane) {
      if (plane !== -1 && plane !== 1) return -1;
      let resolve = vertical.get(plane);
      if (!resolve) {
        const row = plane < 0 ? 0 : height - 1;
        resolve = verticalMaterialSampler(grid, (cx: number) => biomeData.pixels[row * worldSize + cx] & 0xffffff,
          worldSize, uniform);
        vertical.set(plane, resolve);
      }
      return resolve(x, y);
    }
    resolveCellFull(map, x, y, hasEdgeNoise, cell);
    const biome = engineBiomeForColor(cell.color);
    if (!biome?.supported) return -1;
    if (biome.topo !== 2) return surface.materialAt(x, y);
    if (!covered(cell.cx, cell.cy)) return -1;
    if (uniform) {
      const same = uniform(x, y);
      if (same >= 0) return same;
      if (same === BIOME_FILL)
        return Math.max(0, selectComponentForCell(biome, x, y, computeMaterialNoiseDensity(x, y, 1)));
    }
    const hit = resolvePixel(grid, x, y, wangParams);
    if (hit.status === 1) return 0;
    if (hit.status === 2) return hit.mat;
    return Math.max(0, selectComponentForCell(biome, x, y, hit.density));
  }
  return (x: number, y: number) => {
    const offset = K.worldOffX;
    if (center === offset) return at(x, y);
    setTopo2WorldOffX(center);
    try { return at(x, y); }
    finally { setTopo2WorldOffX(offset); }
  };
}
