import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { buildEngineLattice } from '../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js';
import { BIOME_ENGINE, SPAWN_COLORS_BY_BIOME, WANG_COLOR_TO_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { compileMaterialGrid, type MaterialTables } from '../src/telescope/compiled-material-grid';
import { findLiquidSurfaces, loadLiquidMaterialIds } from '../src/telescope/liquid-surfaces';
import { buildIndexedMaterialGrid } from '../src/telescope/material-grid';
import type { PyramidJob } from '../src/telescope/pyramid-job';
import { earlyPlantScan, terrainPlants } from '../src/telescope/terrain-plants';
import { pyramidJob } from '../src/telescope/pyramid-samples';
import { PYRAMID_COLOR } from '../src/telescope/pyramid-plants';
import * as world from '../src/telescope/world-kernel';
import { cachedTerrainUpload, readTerrainUpload } from '../src/telescope/terrain-upload-cache';
import type { TerrainUpload } from '../src/telescope/shared-instant-terrain';

const store = new Map<string, unknown>();
vi.mock('../src/telescope/prepared-world-cache', () => ({
  saveWorldParts: async (world: string, prefix: string, parts: Map<string, unknown>) => {
    for (const [key, value] of parts) store.set(world + prefix + key, structuredClone(value));
  },
  readWorldPart: async (world: string, key: string) => store.get(world + key),
}));

const bytesOfKernel = () => Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer;
const kernel = world.instantiateWorldKernel(bytesOfKernel());
const path = resolve('lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js');
const fork = browserTelescopeSource(readFileSync(path, 'utf8'), path).then(({ code }) => {
  const body = code.slice(code.indexOf('const F ='), code.lastIndexOf('export {'))
    .replace('export function buildEngineLattice', 'function buildEngineLattice');
  const tables = new Function('BIOME_ENGINE','SPAWN_COLORS_BY_BIOME','WANG_COLOR_TO_ID',
    body + '\nreturn { claimedChunks, COLOR_TO_ID, SPAWN_BY_BIOME, ALL_SPAWN };')(
    BIOME_ENGINE, SPAWN_COLORS_BY_BIOME, WANG_COLOR_TO_ID) as MaterialTables;
  for (const key of Object.keys(tables)) expect(code.slice(code.lastIndexOf('export {'))).toContain(key);
  return tables;
});

function compare(a: ArrayBufferView, b: ArrayBufferView) {
  const bytes = (v: ArrayBufferView) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  expect(bytes(a).equals(bytes(b))).toBe(true);
}

async function check(layers: any[], config: Record<string, any>) {
  const api = await kernel;
  const reference = buildEngineLattice(layers, config, 70, 48);
  const expected = buildIndexedMaterialGrid(reference, api)!;
  const ids = await loadLiquidMaterialIds();
  const native = compileMaterialGrid(layers, config, 70, 48, await fork, api, undefined, ids);
  if (!native?.lattice.sparse) throw Error('Expected the sparse material grid');
  const { lattice, upload } = native;
  compare(reference.chunkCovered, lattice.chunkCovered);
  expect(lattice.cov.length).toBeLessThan(reference.cov.length);
  // Walk the reference rectangle independently of the compact row list.
  // Every omitted cell must be positive zero in both reference planes.
  // Compare coverage as bits, including signed zero and NaN payloads.
  const index = native.lattice.sparse.index;
  const words = (a: Float32Array) => new Uint32Array(a.buffer, a.byteOffset, a.length);
  const source = words(reference.cov), packed = words(lattice.cov);
  let cursor = 0;
  for (let y = 0; y < reference.GH; ++y) {
    for (let x = 0; x < reference.GW; ++x) {
      const position = y * reference.GW + x, slot = index(x, y);
      if (slot === -1) {
        if (reference.mat[position] !== 0 || source[position] !== 0)
          throw Error(`Lost a material or coverage value at ${x},${y}`);
      } else {
        if (slot !== cursor++ || reference.mat[position] !== lattice.mat[slot] || source[position] !== packed[slot])
          throw Error(`Material mismatch at ${x},${y}`);
      }
    }
  }
  expect(cursor).toBe(lattice.mat.length);
  for (const key of ['coverage', 'materials', 'runs'] as const) compare(upload.encoded[key], expected.encoded[key]);
  for (const key of ['indices', 'data'] as const) compare(upload.pairs[key], expected.pairs[key]);
  const expectedSurfaces = findLiquidSurfaces(reference, ids, 70);
  expect(findLiquidSurfaces(lattice, ids, 70)).toEqual(expectedSurfaces);
  expect(native.liquidRuns).toBeInstanceOf(Uint32Array);
  expect(findLiquidSurfaces(lattice, ids, 70, 0, native.liquidRuns)).toEqual(expectedSurfaces);
  expect(api.liquid_runs!()).toBe(0); // the snapshot belongs to exactly one call
  return { reference, lattice };
}

it.each([0, 786433191, 4294967295])('keeps the game texture, runs, liquid surfaces and Pyramid jobs exact for seed %i', async seed => {
  const { layers, biomeData, GENERATOR_CONFIG } = await generate({ seed });
  const { reference, lattice } = await check(layers, GENERATOR_CONFIG);
  const native = vi.spyOn(world, 'worldKernel').mockReturnValue(await kernel);
  try {
    for (let i = 0; i < biomeData.pixels.length; i++) {
      if ((biomeData.pixels[i] & 0xffffff) !== PYRAMID_COLOR || !reference.chunkCovered[i]) continue;
      const y = (Math.floor(i / 70) - 14) * 512;
      for (const pw of [-1, 0, 1]) {
        const x = (i % 70 - 35 + pw * 70) * 512;
        const job = pyramidJob(seed, lattice, x, y, 70);
        const before = pyramidJob(seed, reference, x, y, 70);
        expect(!!job).toBe(!!before);
        if (job && before) compare(new Uint8Array(job.input), new Uint8Array(before.input));
      }
    }
    expect(await terrainPlants(seed, 70, 'normal', false, biomeData, lattice))
      .toEqual(await terrainPlants(seed, 70, 'normal', false, biomeData, reference));
  } finally { native.mockRestore(); }
}, 20000);

it('applies clipped overlaps in order, including wrapped votes and both kinds of chunk ownership', async () => {
  const layer = (width: number, mapH: number, minX: number, minY: number, rgb: number) => ({
    width, mapH, minX, minY, w: width * 10, h: mapH * 10, biomeName: 'test',
    buffer: new Uint8Array(width * (mapH + 4) * 3).fill(rgb),
  });
  const layers = [
    layer(180, 130, -1, -1, 255),
    { ...layer(237, 180, 1, 0, 128), validChunks: new Set(['1,1','4,2','5,1','71,1']) },
    { ...layer(19, 22, 1, 1, 0), chunkBasePos: { x: 1, y: 1 } },
    layer(54, 54, 69, 47, 210),
  ];
  await check(layers, {});
  expect(compileMaterialGrid(layers, {}, 64, 48, await fork, await kernel)).toBeUndefined();
  layers[0].buffer = new Uint8Array(2);
  expect(compileMaterialGrid(layers, {}, 70, 48, await fork, await kernel)).toBeUndefined();
});

it.each([false, true])('restores exact planes after a rejected early transfer, including fallback storage (compact %s)', async compact => {
  const layers = [{ width: 156, mapH: 104, minX: 4, minY: 44, w: 1536, h: 1024, biomeName: 'test',
    buffer: new Uint8Array(156 * 108 * 3).fill(255) }];
  const compiled = compileMaterialGrid(layers, {}, 70, 48, await fork, await kernel)!;
  const dense = buildEngineLattice(layers, {}, 70, 48);
  const payload = {
    engine: { lattice: compiled.lattice, chunk: new Uint16Array(70 * 48), width: 70, height: 48 },
    resources: { atlas: { width: 512, height: 8, data: new Uint8Array(compact ? 4096 : 1) } },
    liquids: { width: 512, height: 2, data: new Float32Array(4096) }, elevatorColumns: [], hellRims: [],
  } as unknown as TerrainUpload;
  vi.stubGlobal('indexedDB', {});
  try {
    const upload = await cachedTerrainUpload('seed', 4096, async publish => {
      publish!(compiled.lattice, compiled.upload);
      return payload;
    }, 'miss', undefined, true, () => { throw Error('Transfer failed'); });
    expect(store.size).toBe(1);
    const restored = await readTerrainUpload('seed', 4096);
    for (const name of ['cov', 'mat', 'chunkCovered'] as const) {
      compare(restored!.engine.lattice[name], dense[name]);
      if (!compact) compare(upload.engine.lattice[name], dense[name]);
    }
    if (compact) {
      compare(upload.pairs!.indices, compiled.upload.pairs.indices);
      compare(upload.pairs!.data, compiled.upload.pairs.data);
    }
  } finally { vi.unstubAllGlobals(); store.clear(); }
});

it('only sends complete Pyramid windows and retries rejected helpers on the finished lattice', async () => {
  const seed = 3332;
  const { layers, biomeData, GENERATOR_CONFIG } = await generate({ seed });
  const engine = await kernel;
  const module = await WebAssembly.compile(bytesOfKernel());
  const sent: PyramidJob[] = [];
  let copies = 0, dispatched = 0, batches = 0;
  class Unavailable {
    postMessage({ jobs }: {jobs: PyramidJob[]}) {
      batches++;
      dispatched = copies;
      sent.push(...jobs);
      throw Error('No nested worker');
    }
    terminate() {}
  }
  const active = vi.spyOn(world, 'worldKernel').mockReturnValue(engine);
  const available = vi.spyOn(world, 'worldKernelModule').mockReturnValue(module);
  vi.stubGlobal('Worker', Unavailable);
  try {
    expect(earlyPlantScan(seed, biomeData.pixels, false)).toBeUndefined();
    expect(earlyPlantScan(seed, biomeData.pixels, 0)).toBeUndefined();
    const early = earlyPlantScan(seed, biomeData.pixels, 3)!;
    const compiled = compileMaterialGrid(layers, GENERATOR_CONFIG, 70, 48, await fork, {
      ...engine, material_grid_copy(...args) { copies++; return engine.material_grid_copy(...args); },
    }, early, undefined, 'borrowed')!;
    expect(batches).toBe(2);
    expect(dispatched).toBeGreaterThan(0);
    expect(dispatched).toBeLessThan(copies);
    expect(sent.length).toBe(24);
    expect(early.started).toBeDefined();
    for (const job of sent) {
      const reference = pyramidJob(seed, compiled.lattice, job.x, job.y, 70)!;
      compare(new Uint8Array(job.input), new Uint8Array(reference.input));
    }
    // A helper retry after an atlas allocation needs fresh views of both planes.
    const before = compiled.lattice;
    const cov = before.cov.slice(), mat = before.mat.slice();
    expect(before.cov.buffer).toBe(engine.memory.buffer);
    engine.memory.grow(1);
    compare(before.cov, cov);
    compare(before.mat, mat);
    const expected = await terrainPlants(seed, 70, 'normal', false, biomeData, compiled.lattice);
    expect(await terrainPlants(seed, 70, 'normal', false, biomeData, compiled.lattice, 3, early.started))
      .toEqual(expected);
    expect(sent.length).toBe(24);
  } finally {
    active.mockRestore();
    available.mockRestore();
    vi.unstubAllGlobals();
  }
}, 20000);

it('includes wrapped neighbours and leaves overlapping claims on the ordered path', async () => {
  const pixels = new Uint32Array(70 * 48);
  pixels[0] = PYRAMID_COLOR;
  const available = vi.spyOn(world, 'worldKernelModule').mockReturnValue(await WebAssembly.compile(bytesOfKernel()));
  vi.stubGlobal('Worker', class {});
  try {
    const early = earlyPlantScan(1, pixels, 2)!;
    expect(early.priority.reduce((a,b) => a+b, 0)).toBe(9);
    for (const y of [47, 0, 1]) for (const x of [69, 0, 1]) expect(early.priority[y * 70 + x]).toBe(1);
    const layer = { width: 54, mapH: 54, minX: 0, minY: 0, w: 512, h: 512, biomeName: 'test',
      buffer: new Uint8Array(54 * 58 * 3).fill(255) };
    const read = vi.spyOn(early, 'read');
    const result = compileMaterialGrid([layer, { ...layer, buffer: new Uint8Array(layer.buffer.length) }],
      {}, 70, 48, await fork, await kernel, early)!;
    expect(read).not.toHaveBeenCalled();
    expect(result.lattice.cov.every(v => v === 0)).toBe(true);
    expect(early.started).toBeUndefined();
  } finally {
    available.mockRestore();
    vi.unstubAllGlobals();
  }
});
