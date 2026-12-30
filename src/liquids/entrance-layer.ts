import { ensurePixelSceneData, settleWorldEntrances, type GenerationResult } from '../telescope/telescope-adapter';
import type { StaticTerrainMask } from '../telescope/static-terrain-mask';
import type { SceneTileItem } from '../telescope/pixel-scene-tile-source';
import type { SampledLattice } from '../telescope/world-material-sampler';
import type { MaskBounds } from './mask-index';
import { EMPTY_BASIN, type BasinPlacements } from './basin-placements';
import { preparedWorldPart } from '../telescope/prepared-world-cache';
import { PAD, WIDTH, HEIGHT, prepareEntrances, solveEntrances, entranceTransfers } from './simulation/entrance-samples';
import { entrancePixels } from './entrance-pixels';

export type EntranceCoverage = { mask: StaticTerrainMask; wetBits: Uint8Array };

/** Settle once, before attaching either the cutouts or their replacement art.
 * A pan, zoom or late animation request must never move a second cell. */
export async function entranceLayer(gen: GenerationResult, rooms: BasinPlacements,
  masks: Promise<StaticTerrainMask[]>, scenes: readonly MaskBounds[],
  grid: () => Promise<SampledLattice | undefined>, filter: string | undefined, signal: AbortSignal) {
  const patches = await preparedWorldPart(filter ? gen.worldCacheKey : undefined,
    'entrance-gravity/v1/' + filter, async () => {
      const [lattice, staticMasks] = await Promise.all([grid(), masks]);
      signal.throwIfAborted();
      if (!lattice) throw new Error('Entrance material grid unavailable');
      const jobs = await prepareEntrances({
        seed: gen.seed, biomePixels: gen.biomeData.pixels, lattice, liveBasins: rooms,
        sceneData: { staticMasks, scenes }, current: () => !signal.aborted,
        loadScene: key => ensurePixelSceneData(key, { art: false }),
      });
      signal.throwIfAborted();
      const patches = await Promise.all(jobs.map(async job => typeof Worker === 'undefined'
        ? solveEntrances(job) : (await settleWorldEntrances(job, entranceTransfers(job), signal)).patches));
      signal.throwIfAborted();
      return patches.flat();
    }, 'clone');
  signal.throwIfAborted();
  // Only reuse worker or saved patches for a real dry room of this seed.
  // Bounds must be fixed before allocating any replacement canvases.
  if (!Array.isArray(patches) || patches.length > rooms.size || patches.some(p =>
      p.width !== WIDTH || p.height !== HEIGHT || !Number.isInteger(p.x) || !Number.isInteger(p.y) ||
      rooms.get((p.x + PAD) + ',' + (p.y + PAD))?.key !== EMPTY_BASIN ||
      !(p.edits instanceof Uint32Array) || !(p.before instanceof Uint16Array) ||
      p.edits.length > WIDTH * HEIGHT || p.before.length !== p.edits.length))
    throw new Error('Invalid entrance material patch');
  if (!patches.length) return;
  const painted = await entrancePixels(patches);
  if (painted.length !== patches.length) throw new Error('Missing entrance materials');
  const items: SceneTileItem[] = [], bitmaps = new Map<string, ImageBitmap>();
  const coverage: EntranceCoverage[] = [];
  const release = () => {
    for (const image of bitmaps.values()) image.close();
    bitmaps.clear();
  };
  try {
    for (const { x, y, width, height, pixels, mask, wetBits } of painted) {
      signal.throwIfAborted();
      const sceneKey = 'spill/' + x + ',' + y;
      bitmaps.set(sceneKey, await createImageBitmap(new ImageData(pixels, width, height)));
      coverage.push({ mask, wetBits });
      items.push({ osdX: x, osdY: y, w: width, h: height, sceneKey });
    }
    signal.throwIfAborted();
    return { items, bitmaps, coverage, release };
  } catch (error) { release(); throw error; }
}
