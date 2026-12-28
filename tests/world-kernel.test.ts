import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';
import { materialRegion, copyMaterialChunk } from '../src/telescope/material-region';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { applyTerrainLatticeMajority } from '../src/telescope/terrain-lattice-majority';
import { BIOME_ENGINE, SPAWN_COLORS_BY_BIOME, WANG_COLOR_TO_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { buildEngineLattice } from '../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js';

const path = resolve('lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js');
const source = readFileSync(path, 'utf8');
const wasm = Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer;
const kernel = instantiateWorldKernel(wasm);
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex');

afterEach(() => { vi.unstubAllGlobals(); });

it('ships a standalone module matching the checked-in Rust sources and build settings', async () => {
  const crate = 'native/worldgen';
  const stamp = JSON.parse(readFileSync(resolve(crate, 'generated.json'), 'utf8'));
  const sources = ['Cargo.lock', 'Cargo.toml', ...readdirSync(resolve(crate,'src')).filter(f => f.endsWith('.rs')).map(f => 'src/' + f)];
  expect(stamp.source).toEqual(Object.fromEntries(sources.map(name => [name, hash(readFileSync(resolve(crate, name)))])));
  expect(stamp.wasm).toBe(hash(new Uint8Array(wasm)));
  expect(WebAssembly.Module.imports(await WebAssembly.compile(wasm))).toEqual([]);
  const api = await kernel;
  expect(api.kernel_version()).toBe(1);
  expect(api.input_ptr(0)).toBe(0);
  expect(api.input_ptr(-1)).toBe(0);
  expect(api.material_table()).toBe(0);
  expect(api.material_region(1, 1, 0)).toBe(0);
});

it('starts at most one download per worker and handles refusal before exposing a generator', async () => {
  for (const result of ['blocked', 'error', 'junk', 'ok']) {
    vi.resetModules();
    const api = await import('../src/telescope/world-kernel');
    expect(api.worldKernel()).toBeUndefined();
    const fetch = vi.fn(async () => {
      if (result === 'blocked') throw new TypeError('blocked');
      return new Response(result === 'junk' ? new Uint8Array(42) : wasm, {status: result === 'error' ? 404 : 200});
    });
    vi.stubGlobal('fetch', fetch);
    const ready = api.prepareWorldKernel();
    expect(api.prepareWorldKernel()).toBe(ready);
    expect(await ready).toBe(result === 'ok');
    expect(fetch).toHaveBeenCalledOnce();
    expect(!!api.worldKernel()).toBe(result === 'ok');
  }
});

it('shares in-flight compilation with a worker but never shares its linear memory', async () => {
  vi.resetModules();
  const page = await import('../src/telescope/world-kernel');
  vi.resetModules();
  const worker = await import('../src/telescope/world-kernel');
  const fetch = vi.fn(async () => new Response(wasm));
  vi.stubGlobal('fetch', fetch);
  const pending = page.prepareWorldKernel();
  page.shareWorldKernel({ postMessage(message: unknown) {
    worker.receiveWorldKernel(message);
  } } as Worker);
  expect(await Promise.all([pending, worker.prepareWorldKernel()])).toEqual([true, true]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(worker.worldKernel()!.memory).not.toBe(page.worldKernel()!.memory);
});

it('leaves invalid, short or unrepresentable material inputs to the reference path', async () => {
  const api = await kernel;
  const layer = { buffer: new Uint8Array(15), width: 1, mapH: 1 };
  const source = new Map([[0x123456, 9]]);
  expect(materialRegion({ ...layer, width: 0 }, source, new Set(), api)).toBeUndefined();
  expect(materialRegion({ ...layer, mapH: 2 }, source, new Set(), api)).toBeUndefined();
  expect(materialRegion(layer, new Map([[123, 65534]]), new Set(), api)).toBeUndefined();
  expect(materialRegion(layer, source, new Set([-1]), api)).toBeUndefined();
  const before = layer.buffer.slice();
  expect(materialRegion(layer, source, new Set(), api)?.cov[0]).toBe(0);
  expect(layer.buffer).toEqual(before);
});

it('matches every float rounding for all 65,536 density ramps and preserves the original RGB buffers', async () => {
  const api = await kernel;
  const width = 256, mapH = 256, buffer = new Uint8Array(width * (mapH + 4) * 3);
  const F = Math.fround, inv = F(1 / 255);
  const expected = new Float32Array(width * mapH);
  for (let i = 0; i < expected.length; ++i) {
    const g = i >>> 8, b = i & 255;
    buffer.set([0x81, g, b], (width * 4 + i) * 3);
    const fb = F(b * inv);
    expected[i] = F(F(F(F(g * inv) + fb) + fb) / 3);
  }
  const before = hash(buffer);
  const region = materialRegion({ buffer, width, mapH }, new Map([[0x7000, 9]]), new Set(), api)!;
  expect(Buffer.compare(Buffer.from(region.cov.buffer,region.cov.byteOffset,region.cov.byteLength), Buffer.from(expected.buffer))).toBe(0);
  expect(hash(buffer)).toBe(before);
});

it('uses the full pinned palette, spawn sets, wrap, claimed and disjoint chunks with and without Wasm', async () => {
  const api = await kernel;
  const compiled = await browserTelescopeSource(source, path);
  const body = compiled.code.slice(compiled.code.indexOf('const F ='), compiled.code.lastIndexOf('export {'))
    .replace('export function buildEngineLattice', 'function buildEngineLattice');
  let used = 0;
  const variant = (native: boolean) => new Function('BIOME_ENGINE','SPAWN_COLORS_BY_BIOME','WANG_COLOR_TO_ID',
    'applyTerrainLatticeMajority','copyMaterialChunk','materialRegion', body + '\nreturn buildEngineLattice;')(
    BIOME_ENGINE, SPAWN_COLORS_BY_BIOME, WANG_COLOR_TO_ID, applyTerrainLatticeMajority, copyMaterialChunk,
    (layer: Parameters<typeof materialRegion>[0], colors: Map<number, number>, spawns: Set<number>) => {
      if (!native) return;
      const planes = materialRegion(layer, colors, spawns, api);
      if (planes) used++;
      return planes;
    });
  const palette = WANG_COLOR_TO_ID.map(pair => pair[0]);
  const biome = SPAWN_COLORS_BY_BIOME.find(pair => (pair[1] as number[]).length > 0)!;
  const config = { primary: { color: biome[0] } };
  const colors = [0, 0x010000, 0x010203, 0, ...palette, ...biome[1] as number[]];
  const layers = [
    [312, 210, -1, -1, 'primary'], [267, 205, 1, 2, 'secondary'], [51, 52, 5, 1, 'primary'], [3, 1, 1, 1, 'primary'],
  ].map(([width,mapH,minX,minY,biomeName], i) => {
    const buffer = new Uint8Array(+width * (+mapH + 4) * 3);
    for (let p = 0; p < buffer.length / 3; ++p) {
      const rgb = p % 11 === 0 ? 0 : colors[(p * 19 + i) % colors.length];
      buffer.set([rgb >>> 16, rgb >>> 8, rgb], p * 3);
    }
    return { buffer, width, mapH, minX, minY, biomeName, w: 6 * 512, h: 6 * 512,
      validChunks: i === 1 ? new Set(['2,3','4,4','5,5','1,2','-1,5','6,2']) : undefined };
  });
  const expected = buildEngineLattice(layers, config, 6, 6);
  for (const native of [false, true]) {
    const result = variant(native)(layers, config, 6, 6);
    for (const key of ['cov', 'mat', 'chunkCovered'] as const)
      expect(Buffer.compare(Buffer.from(result[key].buffer), Buffer.from(expected[key].buffer)), key).toBe(0);
  }
  expect(used).toBe(layers.length);
  await expect(browserTelescopeSource(source.replace('F(bl * INV255)', 'F(g * INV255)'), path)).rejects.toThrow('changed Telescope material');
});
