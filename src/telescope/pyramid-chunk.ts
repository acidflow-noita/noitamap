import { samplePyramidJob, type PyramidJob, type PyramidWorld } from './pyramid-job';
import { pyramidPlants } from './pyramid-plants';
import { pyramidSampler } from './pyramid-samples';
import { createWorldGridSampler } from './world-material-sampler';
import type { WorldKernel } from './world-kernel';

/** Resolve a whole physical chunk, including its ordered random draws, on
 * the worker that already has the native samples. Border wobble can select
 * another biome. Resolve it from the same absolute lattice window, and
 * decline the chunk if an unusual displacement goes outside that window. */
export function resolvePyramidChunk(kernel: WorldKernel, job: PyramidJob, world: PyramidWorld) {
  const { x, y, center, input } = job;
  const { seed, pixels, covered, GW, GH } = world;
  const worldSize = center / 256;
  const values = samplePyramidJob(kernel, job);
  if (!values) return;
  const size = 64, area = size * size;
  const left = Math.floor((x + center) / 10) - 6;
  const top = Math.floor((y + 7168) / 10) - 6;
  const cov = new Float32Array(input, 512, area);
  const mat = new Uint16Array(input, 512 + 4 * area, area);
  const index = (sx: number, sy: number) => {
    const u = ((sx - left) % GW + GW) % GW, v = ((sy - top) % GH + GH) % GH;
    if (u >= size || v >= size) throw new RangeError('Missing Pyramid border sample');
    return v * size + u;
  };
  const fallback = createWorldGridSampler({ seed, worldSize, biomeData: { pixels } }, {
    cval: (sx, sy) => cov[index(sx, sy)], mval: (sx, sy) => mat[index(sx, sy)],
  }, (cx, cy) => covered[cy * worldSize + cx]);
  const read = pyramidSampler(seed, x, y, worldSize, pixels, { GW, GH, cov, mat, chunkCovered: covered },
    fallback, kernel, values, true);
  return pyramidPlants(seed, pixels, worldSize, read, x, y);
}
