import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import * as upstream from '../lib/noita-telescope-vm/js/engine_resolve/bitmap_caves.js';
import { ComputeMagicValueFromDoubles } from '../lib/noita-telescope-vm/js/engine_resolve/simplex_noise.js';

const lib = resolve(import.meta.dirname, '../lib');
const caves = resolve(lib, 'noita-telescope-vm/js/engine_resolve/bitmap_caves.js');

afterEach(() => vi.unstubAllEnvs());

it('bounds cave grids and noise offsets while preserving every grid byte after eviction', async () => {
  const source = await readFile(caves, 'utf8');
  const { code } = await browserTelescopeSource(source, caves);
  const api = new Function('ComputeMagicValueFromDoubles', 'tryNativeModifierGrid',
    code.replace(/^import .*$/gm, '').replace(/^export /gm, '') +
    '\nreturn { getModifierGrid, bitmapNoiseNodeOffset, gridCache, _bnCache };')(ComputeMagicValueFromDoubles, () => false);
  const keys = Object.keys(upstream.CAVES_SETUP);
  const first = api.getModifierGrid(1, keys[0]);
  expect(api.getModifierGrid(1, 'none')).toBeNull();
  for (const seed of [1, 786433191, 0xffffffff, 1]) {
    for (const key of keys) {
      const expected = upstream.getModifierGrid(seed, key)!;
      const grid = api.getModifierGrid(seed, key);
      expect(api.getModifierGrid(seed, key)).toBe(grid);
      expect([grid.W, grid.H, grid.node94]).toEqual([expected.W, expected.H, expected.node94]);
      expect(Buffer.from(grid.data.buffer).equals(new Uint8Array(expected.data.buffer))).toBe(true);
      expect(api.gridCache.size).toBeLessThanOrEqual(keys.length * 2);
    }
    expect(api.bitmapNoiseNodeOffset(seed)).toBe(upstream.bitmapNoiseNodeOffset(seed));
    expect(api._bnCache.size).toBeLessThanOrEqual(2);
    if (seed === 786433191) expect(api.getModifierGrid(1, keys[0])).toBe(first);
  }
  expect(api.gridCache.size).toBe(keys.length * 2);
  expect([...api._bnCache.keys()]).toEqual([0xffffffff, 1]);
  expect(api.getModifierGrid(1, keys[0])).not.toBe(first);
  await expect(browserTelescopeSource(source.replace('gridCache.set', 'gridCache.add'), caves))
    .rejects.toThrow('Review changed Telescope cave caches');
});

it('runs pathfinding and cave transforms through the Vite reference filter', async () => {
  vi.stubEnv('NOITAMAP_TELESCOPE', 'lib/noita-telescope');
  const { default: config } = await import('../vite.config');
  const plugins = config.plugins;
  const plugin = plugins?.find(p => p && 'name' in p && p.name === 'telescope-browser-entrypoints');
  expect(plugin).toBeDefined();
  // Run only this configured plugin in memory. Calling its handler directly
  // bypasses the native hook filter and would miss an omitted module.
  const result = await build({
    configFile: false, publicDir: false, logLevel: 'error', plugins: [plugin],
    build: {
      write: false, minify: false,
      rolldownOptions: {
        input: {
          caves,
          regular: resolve(lib, 'noita-telescope/js/pathfinding.js'),
          full: resolve(lib, 'noita-telescope-vm/js/pathfinding.js'),
        },
        external: ['./utils.js'], preserveEntrySignatures: 'strict',
      },
    },
  });
  if (!('output' in result)) throw new Error('Expected one in-memory Vite output');
  for (const name of ['regular', 'full', 'caves']) {
    const chunk = result.output.find(c => c.type === 'chunk' && c.name === name);
    expect(chunk?.type === 'chunk' && chunk.code).toContain(name === 'caves' ? 'gridLimit' : 'traceWangPath');
  }
});

it('rejects upstream paths even when directly requested by a production worker', async () => {
  vi.stubEnv('NOITAMAP_TELESCOPE', 'lib/noita-telescope');
  const { default: config } = await import('../vite.config');
  const plugins = config.worker?.plugins?.() ?? [];
  const names = plugins.map(p => p && 'name' in p ? p.name : '');
  expect(names).not.toContain('telescope-browser-entrypoints');
  const guard = plugins.find(p => p && 'name' in p && p.name === 'project-generator-boundary');
  expect(guard).toBeDefined();
  for (const input of [caves, resolve(lib, 'noita-telescope/js/pathfinding.js'),
    resolve(lib, 'noita-telescope-vm/js/pathfinding.js')]) {
    await expect(build({
      configFile: false, publicDir: false, logLevel: 'error', plugins: [guard],
      build: {
        write: false, minify: false,
        rolldownOptions: { input, external: ['./utils.js'], preserveEntrySignatures: 'strict' },
      },
    })).rejects.toThrow('Reference generator script in ');
  }
});
