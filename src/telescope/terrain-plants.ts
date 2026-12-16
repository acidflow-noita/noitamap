import { createWorldGridSampler, createWorldMaterialSampler } from './world-material-sampler';
import type { TerrainSamples } from './compiled-material-grid';
import { pyramidJob, pyramidSampler } from './pyramid-samples';
import { samplePyramids } from './pyramid-workers';
import { worldKernelModule } from './world-kernel';
import { pyramidPlants, PYRAMID_COLOR } from './pyramid-plants';
import { captureWorlds, visibleWorldSpan } from './world-coverage';
import type { PlantChunk } from './plant-table';
import type { GenerationResult } from './telescope-adapter';

type Region = { x: number; y: number; world: PlantChunk['worlds'][number] };

/** The shader reads these positions before scenes erase terrain. Compute
 * material samples independently, then resolve plants in the original order. */
export function terrainPlants(seed: number, worldSize: number, gameMode: string, isNGP: boolean,
  biomeData: GenerationResult['biomeData'], lattice: TerrainSamples, parallel: boolean | number = false): PlantChunk[] | Promise<PlantChunk[]> {
  const chunks: PlantChunk[] = [], regions: Region[] = [];
  const width = worldSize * 512;
  const pws = captureWorlds(gameMode, isNGP);
  for (let cell = 0; cell < biomeData.pixels.length; cell++) {
    if ((biomeData.pixels[cell] & 0xffffff) !== PYRAMID_COLOR || !lattice.chunkCovered[cell]) continue;
    const y = (Math.floor(cell / worldSize) - 14) * 512;
    const worlds = pws.map(pw => {
      const x = (cell % worldSize - worldSize / 2) * 512 + pw * width;
      const span = visibleWorldSpan(pw, width, gameMode, isNGP);
      const world = { pw, points: [] };
      if (x >= span.minX && x < span.minX + span.width) regions.push({ x, y, world });
      return world;
    });
    chunks.push({ cell, worlds });
  }
  if (!regions.length) return [];
  const { sparse, GW, GH } = lattice;
  const index = (x: number, y: number) => sparse!.index(((x % GW) + GW) % GW, ((y % GH) + GH) % GH);
  const fallback = sparse ? createWorldGridSampler({ seed, worldSize, biomeData }, {
    cval: (x, y) => lattice.cov[index(x, y)] ?? 0,
    mval: (x, y) => lattice.mat[index(x, y)] ?? 0,
  }, (cx, cy) => lattice.chunkCovered[cy * worldSize + cx], true)
    : createWorldMaterialSampler({ seed, worldSize, tileLayers: [], biomeData }, lattice, true);
  const sampler = ({ x, y }: Region, data?: Float32Array) =>
    pyramidSampler(seed, x, y, worldSize, biomeData.pixels, lattice, fallback, undefined, data, true);
  const pilot: ReturnType<typeof pyramidSampler>[] = [];
  function finish(rows?: (Float32Array | undefined)[]) {
    for (const [i, region] of regions.entries()) {
      const read = pilot[i] ?? sampler(region, rows?.[i - pilot.length]);
      region.world.points = pyramidPlants(seed, biomeData.pixels, worldSize, read, region.x, region.y);
    }
    return chunks.filter(chunk => chunk.worlds.some(world => world.points.length));
  }

  const module = parallel && worldKernelModule();
  if (!module || typeof Worker !== 'function' || regions.length < 8 || regions.length > 64) return finish();
  if (sparse && typeof parallel === 'number') {
    // Launch all chunks before atlas construction. Each worker returns only
    // final positions. Retain the source grid until all missing jobs retry.
    const jobs = [];
    for (const { x, y } of regions) {
      const job = pyramidJob(seed, lattice, x, y, worldSize);
      if (!job) return finish();
      jobs.push(job);
    }
    return samplePyramids(module, jobs, parallel, {
      seed, pixels: biomeData.pixels, covered: lattice.chunkCovered, GW, GH,
    }).then(points => {
      for (const [i, region] of regions.entries()) {
        region.world.points = points[i] ?? pyramidPlants(seed, biomeData.pixels, worldSize,
          sampler(region), region.x, region.y);
      }
      return chunks.filter(chunk => chunk.worlds.some(world => world.points.length));
    });
  }
  // A fast kernel costs less than dispatching extra workers. Time three real
  // chunks and reuse their results. The cutoff is ~60 ms for 24 chunks.
  const start = performance.now();
  for (const region of regions.slice(0, 3)) pilot.push(sampler(region));
  if ((performance.now() - start) * regions.length < 60 * pilot.length || pilot.includes(fallback)) return finish();
  const jobs = [];
  for (const { x, y } of regions.slice(pilot.length)) {
    const job = pyramidJob(seed, lattice, x, y, worldSize);
    if (!job) return finish();
    jobs.push(job);
  }
  return samplePyramids(module, jobs, typeof parallel === 'number' ? parallel : undefined).then(finish);
}
