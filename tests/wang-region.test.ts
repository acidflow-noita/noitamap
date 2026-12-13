import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import * as kernel from '../src/telescope/world-kernel';
import { maskUnclaimedChunks } from '../src/telescope/wang-layout';
import { tryWangRegion } from '../src/telescope/wang-region';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { getPathStartSegment } from '../lib/noita-telescope-vm/js/pathfinding.js';
import { BLOCKED_COLORS } from '../lib/noita-telescope-vm/js/pixel_scene_config.js';

const root = resolve(import.meta.dirname, '..');
async function install() {
  const bytes = await readFile(resolve(root, 'src/telescope/worldgen.wasm'));
  const active = await kernel.instantiateWorldKernel(Uint8Array.from(bytes).buffer);
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(active);
  return active;
}
afterEach(() => vi.restoreAllMocks());

it.each([
  [786433191, 0, 'normal'], [0, 0, 'normal'], [4294967295, 1, 'normal'],
  [786433191, 7, 'normal'], [786433191, 0, 'nightmare'],
] as const)('matches the reference Wang grid, routes and reservations for %i, level %i, %s',
  async (seed, ngPlus, gameMode) => {
    await install();
    const { layers, GENERATOR_CONFIG } = await generate({ seed, ngPlus, gameMode });
    const { data, info } = await sharp(resolve(root, 'lib/noita-telescope-vm/data/wang_tiles/extra_layers/coalmine.png'))
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const overlay = { data, width: info.width, height: info.height };
    let regions = 0, reserved = 0, retries = 0;
    for (const layer of layers) {
      const cfg = GENERATOR_CONFIG[layer.biomeName];
      if (!layer.buffer || !cfg?.wangFile || cfg.wangFile.includes('static')) continue;
      const { minX, minY, width, mapH } = layer;
      const start = getPathStartSegment([minX, minY], width, mapH, cfg.wangFile, ngPlus > 0, gameMode);
      const mines = cfg.wangFile.endsWith('coalmine.png');
      const blocked = mines || cfg.wangFile.endsWith('excavationsite.png');
      const native = tryWangRegion(cfg.wangData, width, mapH + 4, minX, minY, seed, ngPlus,
        cfg.extraRerolls || 0, mapH <= 205, start, mines, gameMode === 'nightmare', overlay,
        blocked ? BLOCKED_COLORS : undefined, { colors: cfg.randomColors });
      if (!native) throw Error('Wasm declined ' + layer.biomeName);
      const { region, path } = native;
      expect(region.xmax).toBe(layer.xmax);
      expect(region.ymax).toBe(layer.ymax);
      expect(region.tileSize).toBe(layer.tileSize);
      expect(region.numHTiles).toBe(layer.numHTiles);
      expect(region.numVTiles).toBe(layer.numVTiles);
      expect(Buffer.from(region.tileIndices.buffer).equals(Buffer.from(layer.tileIndices.buffer))).toBe(true);
      expect(region.pixelSceneRooms).toEqual(layer.pixelSceneRooms);
      expect(path.map(({ x, y }) => ({ x, y: y - 4 }))).toEqual(layer.path);
      // The native region is returned before the browser's final chunk ownership pass.
      const bbox = [minX, minY, minX + Math.round(width / 51.2) - 1, minY + Math.round(mapH / 51.2) - 1];
      maskUnclaimedChunks(region.buffer, width, bbox, layer.validChunks);
      expect(Buffer.from(region.buffer).equals(Buffer.from(layer.buffer)), layer.biomeName).toBe(true);
      regions++;
      retries += native.retries;
      reserved += region.pixelSceneRooms.length;
    }
    expect(regions).toBeGreaterThan(20);
    expect(reserved).toBeGreaterThan(0);
    if (seed === 0) expect(retries).toBe(0);
    else expect(retries).toBeGreaterThan(0);
  }, 20000);

it('leaves unsafe numeric coercions, missing kernels and unsupported templates on the JS path', async () => {
  const { GENERATOR_CONFIG } = await generate({ seed: 786433191 });
  const image = GENERATOR_CONFIG.coalmine.wangData;
  const run = (seed: number, ng = 0, extra = 0, input = image) =>
    tryWangRegion(input, 256, 107, 34, 14, seed, ng, extra, false, null, false, false);
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(undefined);
  expect(run(42)).toBeUndefined();
  await install();
  for (const bad of [NaN, Infinity, -1, 0.5, 2 ** 32]) {
    expect(run(bad)).toBeUndefined();
    expect(run(0, bad)).toBeUndefined();
    expect(run(0, 0, bad)).toBeUndefined();
  }
  expect(run(42, 0, 0, { width: 4, height: 4, data: new Uint8Array(64) })).toBeUndefined();
  const first = run(42)!.region.buffer, saved = first.slice();
  expect(run(0xffffffff)!.region.buffer).not.toBe(first);
  expect(Buffer.from(first).equals(Buffer.from(saved))).toBe(true);
});
