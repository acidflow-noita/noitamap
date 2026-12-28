import { loadOnce } from './load-once';
import { compositeTerrain } from './terrain-backgrounds';
import { readRGBA, writeRGBA, type TerrainScene, type TerrainSceneSource } from './terrain-scenes';
import { EDGE_DECAL_HALO, initEdgeDecalAtlas, stampEdgeDecals } from 'noita-telescope-full-pixels/edge_decals.js';
import { sceneMaterialGrid } from './scene-material-grid';
import { createGenerationCheckpoint } from './generation-task';
import type { GenerationResult } from './telescope-adapter';
import type { SampledLattice } from './world-material-sampler';
import Flatbush from 'flatbush';

const worldSampler = loadOnce(() => import('./world-material-sampler'));

export type SceneGrid = ReturnType<typeof sceneMaterialGrid> & { clip?: {x:number; y:number; width:number; height:number} };
export type EdgePlacement = TerrainScene & { entranceOrigin?: {x: number; y: number} };
type EdgeField = { seed: number; worldSize: number; biomeData: {pixels: ArrayLike<number>} };
export type SceneEdgeWorld = EdgeField & {
  lattice?: SampledLattice;
  materialAt(x: number, y: number): number;
  readMaterials?(cells: Int16Array, x: number, y: number, width: number, height: number, current: () => boolean): Promise<void>;
  current(): boolean;
  nearby?(x: number, y: number, width: number, height: number, local: SceneGrid[]): Promise<SceneGrid[]>;
};

/** Native terrain tiles and display-only art use the same world coordinates,
 * halo and ordered scene paint pass. The stamper updates the material buffer
 * in place, including FORCE AIR. */
export function stampWorldMaterialTile(field: EdgeField, materials: Int16Array, width: number, height: number,
  x: number, y: number, scenes: SceneGrid[]) {
  return stampEdgeDecals(materials, width, height, x, y, field.seed, {
    scenes, mapWidth: field.worldSize, biomeData: field.biomeData,
    chunkShiftX: field.worldSize * 256 % 512, inset: EDGE_DECAL_HALO,
  });
}

export async function createSceneEdgeWorld(result: GenerationResult, current = () => true,
  placements: EdgePlacement[] = [], load?: (scene: EdgePlacement) => Promise<SceneGrid | undefined>,
  grid?: Promise<SampledLattice | undefined>): Promise<SceneEdgeWorld> {
  // The viewer already owns the grid reader. Keep its GL backend out of
  // this shared painter and avoid a second import before sampling.
  const [{ createWorldMaterialSampler }, lattice] = await Promise.all([worldSampler(), grid]);
  // Overview borders only sample materials. Index the scene halo on the
  // first close-up, preserving the input order for overlapping stamps.
  let index: Flatbush | undefined;
  const grids = new Map<number, Promise<SceneGrid | undefined>>();
  return { lattice, seed: result.seed, worldSize: result.worldSize, biomeData: result.biomeData,
    materialAt: createWorldMaterialSampler(result, lattice), current,
    async nearby(x, y, w, h, local) {
      if (!index && placements.length) {
        const built = new Flatbush(placements.length);
        for (const s of placements) built.add(s.x, s.y, s.x + s.width, s.y + s.height);
        built.finish();
        index = built;
      }
      const ids = index?.search(x, y, x + w, y + h).sort((a, b) => a - b) ?? [];
      const ordered: SceneGrid[] = [];
      const used = new Set<SceneGrid>();
      for (const id of ids) {
        const s = placements[id], origin = s.entranceOrigin ?? s;
        // Floor-only display crops and complete templates use the same
        // placement. The caller supplies its active visual/material options.
        const supplied = local.find(g => g.key === s.key.split('#')[0] && g.x === origin.x &&
          (g.clip ? g.clip.x === s.x && g.clip.y === s.y && g.clip.width === s.width && g.clip.height === s.height :
            g.y === origin.y || (g.y > origin.y && g.y + g.height === s.y + s.height)));
        if (supplied) {
          if (!used.has(supplied)) { ordered.push(supplied); used.add(supplied); }
          continue;
        }
        let pending = grids.get(id);
        if (!pending && load) {
          pending = load(s).catch(err => { grids.delete(id); throw err; });
          grids.set(id, pending);
          if (grids.size > 128) grids.delete(grids.keys().next().value!);
        }
        const g = await pending;
        if (g) ordered.push(g);
      }
      for (const grid of local) if (!used.has(grid)) ordered.push(grid);
      return ordered;
    } };
}

export async function paintWorldSceneEdges(pixels: Uint8ClampedArray, stride: number, offset: number,
  x: number, y: number, width: number, height: number, world: SceneEdgeWorld, local: SceneGrid[],
  canPaint: (pixel: number) => boolean) {
  await initEdgeDecalAtlas();
  const pad = EDGE_DECAL_HALO, padded = width + 2 * pad, rows = height + 2 * pad;
  const cells = new Int16Array(padded * rows), left = x - pad, top = y - pad;
  const scenes = world.nearby ? await world.nearby(left, top, padded, rows, local) : local;
  const checkpoint = createGenerationCheckpoint();
  if (world.readMaterials) await world.readMaterials(cells, left, top, padded, rows, world.current);
  else for (let row = 0; row < rows; row++) {
    if (!world.current()) return;
    for (let col = 0; col < padded; col++) cells[row * padded + col] = world.materialAt(left + col, top + row);
    const pause = checkpoint();
    if (pause) await pause;
  }
  if (!world.current()) return;
  // Keep the complete halo for each strip. Slice the input because painting a
  // scene changes its underlying cells; the next strip needs untouched input.
  for (let row = 0; row < height; row += 64) {
    if (!world.current()) return;
    const n = Math.min(64, height - row);
    const block = cells.slice(row * padded, (row + n + 2 * pad) * padded);
    const decals = stampWorldMaterialTile(world, block, padded, n + 2 * pad, left, top + row, scenes);
    for (let dy = 0; dy < n; dy++) for (let col = 0; col < width; col++) {
      const dst = offset + (row + dy) * stride + col, src = ((dy + pad) * padded + pad + col) * 4;
      if (decals[src + 3] && canPaint(dst))
        writeRGBA(pixels, dst * 4, compositeTerrain(readRGBA(decals, src), readRGBA(pixels, dst * 4)));
    }
    const pause = checkpoint();
    if (pause) await pause;
  }
}

export async function paintSceneEdges(pixels: Uint8ClampedArray, placed: TerrainScene, source: TerrainSceneSource, world: SceneEdgeWorld) {
  // Untouched pixels outside this scene's ownership show the layer below it.
  await paintWorldSceneEdges(pixels, source.width, 0, placed.x, placed.y, source.width, source.height, world,
    [sceneMaterialGrid(placed, source)], i => !!source.data[i * 4 + 3]);
}
