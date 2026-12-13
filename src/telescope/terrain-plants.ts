import { createWorldMaterialSampler, type WorldMaterialLattice } from './world-material-sampler';
import { pyramidSampler } from './pyramid-samples';
import { pyramidPlants, PYRAMID_COLOR } from './pyramid-plants';
import { captureWorlds, visibleWorldSpan } from './world-coverage';
import type { PlantChunk } from './plant-table';
import type { GenerationResult } from './telescope-adapter';

/** The seeded post-terrain pass runs on the CPU preparation worker, once for
 * the whole map. The shader reads its output before scenes erase terrain. */
export function terrainPlants(seed: number, worldSize: number, gameMode: string, isNGP: boolean,
  biomeData: GenerationResult['biomeData'], lattice: WorldMaterialLattice): PlantChunk[] {
  let sample: ReturnType<typeof createWorldMaterialSampler> | undefined;
  const chunks: PlantChunk[] = [];
  const width = worldSize * 512;
  const pws = captureWorlds(gameMode, isNGP);
  for (let cell = 0; cell < biomeData.pixels.length; cell++) {
    if ((biomeData.pixels[cell] & 0xffffff) !== PYRAMID_COLOR || !lattice.chunkCovered[cell]) continue;
    sample ??= createWorldMaterialSampler({ seed, worldSize, tileLayers: [], biomeData }, lattice, true);
    const y0 = (Math.floor(cell / worldSize) - 14) * 512;
    const worlds = pws.map(pw => {
      const x0 = (cell % worldSize - worldSize / 2) * 512 + pw * width;
      const span = visibleWorldSpan(pw, width, gameMode, isNGP);
      const points = x0 < span.minX || x0 >= span.minX + span.width ? []
        : pyramidPlants(seed, biomeData.pixels, worldSize,
          pyramidSampler(seed, x0, y0, worldSize, biomeData.pixels, lattice, sample!), x0, y0);
      return { pw, points };
    });
    if (worlds.some(({ points }) => points.length)) chunks.push({ cell, worlds });
  }
  return chunks;
}
