import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as world from '../src/telescope/world-kernel';
import * as materialGrid from '../src/telescope/material-grid';
import { buildEngineLattice } from '../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js';
import type { TerrainUpload } from '../src/telescope/shared-instant-terrain';
import { cachedTerrainUpload, packTerrainLattice, readTerrainUpload, unpackTerrainLattice } from '../src/telescope/terrain-upload-cache';

const entries = new Map<string, any>();
vi.mock('../src/telescope/prepared-world-cache', () => ({
  readWorldPart: async (world: string, part: string) => entries.get(world + '/' + part),
  saveWorldParts: async (world: string, prefix: string, values: Map<string, unknown>) => {
    for (const [key, value] of values) entries.set(world + '/' + prefix + key, value);
  },
}));

beforeEach(() => { vi.stubGlobal('indexedDB', {}); });
afterEach(() => { vi.unstubAllGlobals(); entries.clear(); });

function lattice(width = 6, height = 6) {
  const stride = Math.trunc(width * 512 / 10), rows = Math.trunc(height * 512 / 10);
  const buffer = new Uint8Array(stride * (rows + 4) * 3);
  for (let i = 0; i < buffer.length; i++) buffer[i] = (i * 97) & 255;
  return buildEngineLattice([{
    biomeName: 'test', buffer, minX: 0, minY: 0, width: stride, mapH: rows,
    validChunks: new Set(['0,0', '3,4', '4,4', '5,4', '0,5', '5,5']),
  }], {}, width, height);
}

it('replays the actual builder across disjoint spans, 52-sample chunks and final row padding byte for byte', () => {
  const source = lattice();
  const payloads = new Uint32Array(source.cov.buffer);
  payloads.set([0x80000000, 0x7fa12345, 0xffc54321, 0x00000001]);
  source.mat[0] = 65535;
  const packed = packTerrainLattice(source, 6, 6)!;
  expect(packed.bits.length).toBe(3 * 51 * 51 + 154 * 52);
  expect(packed.mat.length).toBe(packed.bits.length);
  const restored = unpackTerrainLattice(structuredClone(packed), 6, 6)!;
  for (const key of ['cov', 'mat', 'chunkCovered'] as const)
    expect(Buffer.from(restored[key].buffer).equals(Buffer.from(source[key].buffer))).toBe(true);
});

it('never drops unclaimed signed zero, NaN payloads or material bytes', () => {
  const source = lattice();
  const bits = new Uint32Array(source.cov.buffer);
  for (const value of [0x80000000, 0x7fa12345]) {
    bits[51] = value;
    expect(packTerrainLattice(source, 6, 6)).toBeUndefined();
  }
  bits[51] = 0;
  source.mat[51] = 1;
  expect(packTerrainLattice(source, 6, 6)).toBeUndefined();
});

it('rejects malformed coverage, dimensions, types and mismatched lengths before allocating textures', () => {
  const packed = packTerrainLattice(lattice(), 6, 6)!;
  for (const bad of [
    { ...packed, GW: 1e9 }, { ...packed, GH: 0 }, { ...packed, chunkCovered: packed.chunkCovered.slice(1) },
    { ...packed, chunkCovered: new Uint8Array(36).fill(2) }, { ...packed, chunkCovered: new Uint8Array(36) },
    { ...packed, bits: packed.bits.slice(1) }, { ...packed, bits: new Float32Array(packed.bits.buffer) },
    { ...packed, mat: packed.mat.slice(1) },
  ]) expect(unpackTerrainLattice(bad as typeof packed, 6, 6)).toBeUndefined();
  expect(unpackTerrainLattice(packed, 6, 1e9)).toBeUndefined();
});

function upload(width: number): TerrainUpload {
  const height = 48;
  return {
    resources: { atlas: { data: new Uint8Array([7]) } },
    engine: {
      width, height, chunk: new Uint16Array(width * height),
      lattice: { GW: Math.trunc(width * 512 / 10), GH: 2457, chunkCovered: new Uint8Array(width * height),
        cov: new Float32Array(Math.trunc(width * 512 / 10) * 2457), mat: new Uint16Array(Math.trunc(width * 512 / 10) * 2457) },
    },
    liquids: { data: new Float32Array([1]) }, elevatorColumns: [], hellRims: [],
  } as unknown as TerrainUpload;
}

it('keeps the original fresh upload and restores the same storage format on both read paths', async () => {
  const fresh = upload(64), build = vi.fn(async () => fresh);
  fresh.engine.lattice.chunkCovered[1] = 1;
  fresh.engine.lattice.cov[51] = -1;
  expect(await cachedTerrainUpload('world', 4096, build)).toBe(fresh);
  const stored = entries.get('world/terrain/claimed-v1/4096');
  expect(stored.engine.lattice.cov).toBeUndefined();
  expect(stored.engine.lattice.bits).toHaveLength(51 * 51);
  expect(stored.resources).toBe(fresh.resources);
  expect((await readTerrainUpload('world', 4096))?.engine.lattice.cov[51]).toBe(-1);
  expect((await cachedTerrainUpload('world', 4096, build)).engine.lattice.cov[51]).toBe(-1);
  expect(build).toHaveBeenCalledOnce();
  expect(await readTerrainUpload('world', 8192)).toBeUndefined();
  stored.engine.lattice.bits = new Uint32Array();
  expect(await readTerrainUpload('world', 4096)).toBeUndefined();
  expect(await cachedTerrainUpload('world', 4096, build)).toBe(fresh);
  expect(build).toHaveBeenCalledTimes(2);
});

it('uses valid existing dense uploads without a rebuild or rewrite and preserves unexpected padding', async () => {
  const fresh = upload(70), build = vi.fn(async () => fresh);
  fresh.engine.lattice.mat[99] = 65535;
  await cachedTerrainUpload('world', 8192, build);
  expect(entries.get('world/terrain/8192')).toBe(fresh);
  expect(await cachedTerrainUpload('world', 8192, build)).toBe(fresh);
  expect(build).toHaveBeenCalledOnce();
  expect(entries.size).toBe(1);
  fresh.engine.lattice.mat = new Uint16Array();
  expect(await readTerrainUpload('world', 8192)).toBeUndefined();
});

it('builds a direct upload once when the worker has already reported a miss', async () => {
  const stub = vi.spyOn(entries, 'get');
  try {
    const fresh = upload(64), build = vi.fn(async () => fresh);
    await expect(cachedTerrainUpload('seed', 4096, build, 'miss')).resolves.toBe(fresh);
    expect(stub).not.toHaveBeenCalled();
    expect(build).toHaveBeenCalledOnce();
    expect(entries.has('seed/terrain/claimed-v1/4096')).toBe(true);
  } finally { stub.mockRestore(); }
});

it.each([true, false])('keeps the full upload and disk cache accurate after early material transfer (success %s)', async success => {
  const fresh = upload(70);
  Object.assign(fresh.resources.atlas, { width: 512, height: 8, data: new Uint8Array(4096) });
  Object.assign(fresh.liquids, { width: 512, height: 2, data: new Float32Array(4096) });
  const lattice = fresh.engine.lattice;
  lattice.chunkCovered[1] = 1;
  lattice.cov[51] = -1;
  lattice.mat[51] = 4321;
  let received: import('../src/telescope/terrain-upload-cache').IndexedMaterialGrid | undefined;
  const result = await cachedTerrainUpload('world', 4096, async send => {
    send!(lattice);
    expect(!!received).toBe(success);
    expect(lattice.chunkCovered[1]).toBe(1);
    expect(lattice.cov[51]).toBe(-1);
    expect(lattice.mat[51]).toBe(4321);
    return fresh;
  }, 'miss', undefined, true, grid => {
    if (!success) throw new Error('Transfer failed');
    received = structuredClone(grid, { transfer: [grid.pairs.data.buffer, grid.pairs.indices.buffer] });
  });
  expect(!!result.pairs).toBe(!success);
  const direct = received ?? result.engine.lattice;
  const restored = (await readTerrainUpload('world', 4096, undefined, true))!.engine.lattice;
  expect(direct.chunkCovered).toEqual(restored.chunkCovered);
  for (const name of ['indices', 'data'] as const)
    expect(Buffer.from(direct.pairs[name].buffer).equals(Buffer.from(restored.pairs[name].buffer))).toBe(true);
});

it('uses the native encoder only for a fresh direct grid and keeps cached runs after transferring its textures', async () => {
  const kernel = await world.instantiateWorldKernel(Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer);
  const active = vi.spyOn(world, 'worldKernel').mockReturnValue(kernel);
  const native = vi.spyOn(materialGrid, 'buildIndexedMaterialGrid');
  try {
    const fresh = upload(70);
    Object.assign(fresh.resources.atlas, { width: 512, height: 8, data: new Uint8Array(4096) });
    Object.assign(fresh.liquids, { width: 512, height: 2, data: new Float32Array(4096) });
    const lattice = fresh.engine.lattice;
    lattice.chunkCovered[1] = 1;
    lattice.cov[51] = -1;
    lattice.mat[51] = 234;
    const control = await cachedTerrainUpload('control', 4096, async () => fresh, 'miss', undefined, true);
    expect(native).not.toHaveBeenCalled();
    let delivered: import('../src/telescope/terrain-upload-cache').IndexedMaterialGrid | undefined;
    const build = vi.fn(async (emit?: (grid: typeof lattice) => void) => { emit?.(lattice); return fresh; });
    const publish = (grid: import('../src/telescope/terrain-upload-cache').IndexedMaterialGrid) => {
      delivered = structuredClone(grid, { transfer: [grid.pairs.data.buffer, grid.pairs.indices.buffer] });
    };
    await cachedTerrainUpload('world', 4096, build, 'miss', undefined, true, publish);
    expect(native.mock.results[0].value).toBeDefined();
    const saved = entries.get('world/terrain/runs-v1/4096');
    expect(saved.engine.lattice).toEqual(entries.get('control/terrain/runs-v1/4096').engine.lattice);
    const restored = await cachedTerrainUpload('world', 4096, build, 'read', undefined, true, publish);
    expect(build).toHaveBeenCalledOnce();
    expect(native).toHaveBeenCalledOnce();
    for (const key of ['data', 'indices'] as const) {
      const expected = Buffer.from(control.pairs![key].buffer);
      expect(expected.equals(Buffer.from(delivered!.pairs[key].buffer))).toBe(true);
      expect(expected.equals(Buffer.from(restored.pairs![key].buffer))).toBe(true);
    }
  } finally { native.mockRestore(); active.mockRestore(); }
});

it('stores complete uploads losslessly, rejects damaged payloads and can still read older entries', async () => {
  const fresh = upload(70);
  const atlas = fresh.resources.atlas;
  Object.assign(atlas, { width: 512, height: 8, data: new Uint8Array(4096) });
  Object.assign(fresh.liquids, { width: 512, height: 2, data: new Float32Array(4096) });
  const lattice = fresh.engine.lattice;
  lattice.chunkCovered[1] = 1;
  // Include unclaimed payloads so a later renderer cannot silently lose them.
  new Uint32Array(lattice.cov.buffer).set([0x80000000, 0x7fa12345], 12);
  lattice.mat[13] = 65535;
  lattice.cov[51] = -1;
  atlas.data.set([1, 2, 3, 4], 15);
  new Uint32Array(fresh.liquids.data.buffer).set([0x7fc12345, 0x80000000], 87);
  const key = 'world/terrain/runs-v1/4096';
  const build = vi.fn(async () => fresh);
  expect(await cachedTerrainUpload('world', 4096, build, 'miss')).toBe(fresh);
  expect(entries.size).toBe(1);
  const stored = entries.get(key);
  expect(stored.engine.lattice.cov).toBeUndefined();
  expect(stored.resources.atlas.data.byteLength).toBeLessThan(atlas.data.byteLength);
  expect(stored.liquids.data.byteLength).toBeLessThan(fresh.liquids.data.byteLength);
  entries.set(key, structuredClone(stored));
  const restored = await cachedTerrainUpload('world', 4096, build);
  expect(build).toHaveBeenCalledOnce();
  expect(restored.pairs).toBeUndefined();
  const indexed = await readTerrainUpload('world', 4096, undefined, true);
  expect(indexed?.pairs?.indices.length).toBe(lattice.cov.length);
  expect(indexed?.engine.lattice.pairs).toBe(indexed?.pairs);
  expect(indexed?.engine.lattice).not.toHaveProperty('cov');
  expect(indexed?.engine.lattice).not.toHaveProperty('mat');
  expect(indexed?.engine.lattice.chunkCovered).toEqual(lattice.chunkCovered);
  expect(indexed?.pairs?.indices).toBeInstanceOf(Uint8Array);
  expect(indexed?.pairs?.data[(51 >> 3) * 512 + indexed.pairs.indices[51]]).toBe(-1);
  expect(stored.pairs).toBeUndefined();
  for (const [a, b] of [[lattice.cov, restored.engine.lattice.cov], [lattice.mat, restored.engine.lattice.mat],
    [atlas.data, restored.resources.atlas.data], [fresh.liquids.data, restored.liquids.data]]) {
    expect(a.constructor).toBe(b.constructor);
    expect(a.buffer).not.toBe(b.buffer);
    expect(Buffer.from(a.buffer).equals(Buffer.from(b.buffer))).toBe(true);
  }
  for (const mutate of [
    (x: any) => { x.engine.lattice.GW = 1e9; },
    (x: any) => { x.engine.lattice.runs = new Uint16Array(0); },
    (x: any) => { x.engine.lattice.coverage.fill(0); x.engine.lattice.materials.fill(0); },
    (x: any) => { x.engine.lattice.materials = x.engine.lattice.materials.slice(1); },
    (x: any) => { x.engine.lattice.coverage = new Float32Array(1024); },
    (x: any) => { x.engine.lattice.chunkCovered[3] = 2; },
    (x: any) => { x.resources.atlas.data = new Uint32Array([0]); },
    (x: any) => { x.liquids.width = 1e9; },
    (x: any) => { x.liquids.data = new Uint8Array(10); },
  ]) {
    const copy = structuredClone(stored);
    mutate(copy);
    entries.set(key, copy);
    expect(await readTerrainUpload('world', 4096)).toBeUndefined();
    expect(await readTerrainUpload('world', 4096, 123, true)).toBeUndefined();
  }
  entries.set('world/terrain/4096', fresh);
  expect(await readTerrainUpload('world', 4096)).toBe(fresh);
});

it('recovers the matching cave texture and ignores missing, stale or damaged extra rows independently', async () => {
  const fresh = upload(70);
  Object.assign(fresh.resources.atlas, { width: 512, height: 8, data: new Uint8Array(4096) });
  Object.assign(fresh.liquids, { width: 512, height: 2, data: new Float32Array(4096) });
  const { buildSinHashAndGrids } = await import('../lib/noita-telescope-vm/js/gl/engine_resources.js');
  const texture = buildSinHashAndGrids(195331);
  const live = { seed: 195331, texture };
  await cachedTerrainUpload('seed', 4096, async () => fresh, 'miss', live);
  const direct = await cachedTerrainUpload('direct', 4096, async () => fresh, 'miss', live, true);
  expect(direct.pairs?.indices.length).toBe(fresh.engine.lattice.mat.length);
  expect(direct.engine.lattice).not.toHaveProperty('mat');
  expect(direct.engine.lattice).not.toHaveProperty('cov');
  const copy = structuredClone(direct);
  expect(copy.engine.lattice.pairs).toBe(copy.pairs);
  expect(fresh.engine.lattice.mat.length).toBeGreaterThan(0);
  expect(entries.get('direct/terrain/runs-v1/4096').pairs).toBeUndefined();
  const stored = entries.get('seed/terrain/runs-v1/4096');
  expect(stored.caves.words.byteLength).toBeLessThan(texture.data.byteLength / 4);
  const seeded = await readTerrainUpload('seed', 4096, live.seed);
  expect(Buffer.compare(Buffer.from(seeded!.sinHash!.data.buffer), Buffer.from(texture.data.buffer))).toBe(0);
  expect((await readTerrainUpload('seed', 4096, live.seed + 1))?.sinHash).toBeUndefined();
  stored.caves.words = stored.caves.words.slice(0, 100);
  const damaged = await readTerrainUpload('seed', 4096, live.seed);
  expect(damaged?.sinHash).toBeUndefined();
  expect(damaged?.engine.width).toBe(70);
  delete stored.caves;
  expect((await readTerrainUpload('seed', 4096, live.seed))?.engine.width).toBe(70);
});
