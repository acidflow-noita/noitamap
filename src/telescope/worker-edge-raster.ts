import { edgeSamples } from './edge-samples';
import { EDGE_DECAL_HALO, initEdgeDecalAtlas } from 'noita-telescope-full-pixels/edge_decals.js';
import { createEdgeMaterialReader, type edgeLatticeWindow } from './native-edge-patch';
import { stampWorldMaterialTile, type SceneGrid } from './scene-material-edges';
import { createWorldGridSampler, createWorldMaterialSampler } from './world-material-sampler';
import type { TileLayer } from './telescope-adapter';

export { initEdgeDecalAtlas as prepareEdgeAtlas };

export async function createWorkerEdgeRaster(seed: number, worldSize: number, pixels: Uint32Array,
  source: { covered: Uint8Array } | { layers: TileLayer[] }) {
  await initEdgeDecalAtlas();
  let grid: ReturnType<typeof edgeLatticeWindow>;
  function index(x: number, y: number) {
    const dx = x - grid.left, dy = y - grid.top;
    if (dx < 0 || dy < 0 || dx >= grid.cols || dy >= grid.rows) throw new RangeError('Edge sample outside supplied lattice');
    return dy * grid.cols + dx;
  }
  const field = { seed, worldSize, biomeData: { pixels } };
  const sampler = (uniform: boolean) => 'layers' in source
    ? createWorldMaterialSampler({ ...field, tileLayers: source.layers }, undefined, uniform)
    : createWorldGridSampler(field, { cval: (x, y) => grid.cov[index(x, y)],
      mval: (x, y) => grid.mat[index(x, y)] }, (cx, cy) => source.covered[cy * worldSize + cx], uniform);
  const materialAt = sampler(true);
  let exact: typeof materialAt | undefined;
  function sampleBorder(x: number, y: number, window: typeof grid, cells: Uint32Array) {
    grid = window;
    const at = exact ??= sampler(false);
    const ids = new Int32Array(cells.length);
    for (let i = 0; i < cells.length; i++) {
      const offset = cells[i] & 0x3ffff;
      ids[i] = at(x + (offset & 511), y + (offset >>> 9));
    }
    return ids;
  }
  const readMaterials = createEdgeMaterialReader(materialAt);
  const render = async (x: number, y: number, width: number, height: number, window: typeof grid, scenes: SceneGrid[], current: () => boolean) => {
    grid = window;
    const pad = EDGE_DECAL_HALO, stride = width + 2 * pad, rows = height + 2 * pad;
    const materials = new Int16Array(stride * rows);
    const batch = window && 'covered' in source ? edgeSamples(window, field, source.covered, materialAt) : undefined;
    await readMaterials(materials, x - pad, y - pad, stride, rows, current, batch);
    const image = new Uint8ClampedArray(width * height * 4);
    if (!current()) return image;
    const decals = stampWorldMaterialTile(field, materials, stride, rows, x - pad, y - pad, scenes);
    // This layer starts transparent. Cropping a stamped native rectangle is
    // exactly source-over onto transparent black, including partial alpha.
    for (let row = 0; row < height; row++) {
      const offset = ((row + pad) * stride + pad) * 4;
      image.set(decals.subarray(offset, offset + width * 4), row * width * 4);
    }
    return image;
  };
  return Object.assign(render, { sampleBorder });
}
