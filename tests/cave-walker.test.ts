import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { caveWalker } from '../src/telescope/cave-walker';
import { sineTable } from '../src/telescope/terrain-cave-cache';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';
import { ComputeMagicValueFromDoubles } from '../lib/noita-telescope-vm/js/engine_resolve/simplex_noise.js';

const root = resolve(import.meta.dirname, '../lib/noita-telescope-vm/js');
const source = resolve(root, 'engine_resolve/bitmap_caves.js');
const texture = resolve(root, 'gl/engine_resources.js');
const inputs = Promise.all([readFile(source, 'utf8'), readFile(texture, 'utf8'),
  readFile('src/telescope/worldgen.wasm').then(raw => instantiateWorldKernel(Uint8Array.from(raw).buffer))]);
const seeds = [0, 1, 2, 3332, 195331, 1064400, 63343790, 491315506, 494368878, 786433191, 0x7ffffffe, 0x7fffffff,
  0x80000000, 0xfffffffd, 0xfffffffe, 0xffffffff];

function compiler(caves: string, shader: string) {
  const helpers = shader.slice(shader.indexOf('export const SIN_HASH_MIN'), shader.indexOf('export function buildMatColorTable'));
  return new Function('ComputeMagicValueFromDoubles',
    (caves + '\n' + helpers).replace(/^import .*$/gm, '').replace(/^export /gm, '') +
    '\nreturn { buildSinHashAndGrids, generateGridFromState, gridSeedFromWorldSeed, minstdSeedAndStep, CAVES_SETUP };'
  )(ComputeMagicValueFromDoubles);
}

afterEach(() => vi.unstubAllGlobals());

it('produces every final modifier pixel with independent later passes for both pairs of biomes', async () => {
  const [raw, shader, kernel] = await inputs;
  const [caves, gpu] = await Promise.all([browserTelescopeSource(raw, source), browserTelescopeSource(shader, texture)]);
  // Use independent caches so the first caller cannot supply the other's grid.
  const fallback = compiler(caves!.code, gpu!.code), current = compiler(caves!.code, gpu!.code);
  const run = vi.fn(kernel.cave_walk!);
  const native = { ...kernel, cave_walk: run };
  for (const seed of seeds) {
    const expected = fallback.buildSinHashAndGrids(seed);
    const result = current.buildSinHashAndGrids(seed, caveWalker(native), sineTable());
    expect(run).toHaveBeenCalledTimes(2);
    run.mockClear();
    expect(result.width).toBe(expected.width);
    expect(result.height).toBe(expected.height);
    expect(Buffer.compare(Buffer.from(result.data.buffer), Buffer.from(expected.data.buffer))).toBe(0);
  }
});

it('preserves the first pass state, including nonstandard MINSTD seeds and recursively shortened paths', async () => {
  const [raw, shader, kernel] = await inputs;
  const caves = await browserTelescopeSource(raw, source);
  const reference = compiler(caves!.code.replace("if (globalThis.PHASE_HOOK) globalThis.PHASE_HOOK('A', g);",
    'g.end = st.s; return;'), shader);
  for (const seed of seeds) {
    const begin = reference.minstdSeedAndStep(reference.gridSeedFromWorldSeed(seed));
    const walk = caveWalker(kernel)!;
    for (const key of ['$biome_winter', '$biome_desert']) {
      const state = { s: begin };
      const expected = reference.generateGridFromState(key, begin);
      const grid = { W: 512, H: 256, data: new Float32Array(512 * 256) };
      expect(walk(reference.CAVES_SETUP[key], grid, state)).toBe(true);
      expect(state.s).toBe(expected.end);
      expect(Buffer.compare(Buffer.from(grid.data.buffer), Buffer.from(expected.data.buffer))).toBe(0);
      // Noita 9dbd52c, emulated 0x868f70 through the end of phase A
      // (0x869cf2). The first surface cave has 11 possible children.
      if (seed === 491315506 && key === '$biome_winter') {
        expect(state.s).toBe(1495607529);
        expect(createHash('sha256').update(grid.data).digest('hex'))
          .toBe('84741aa0c322d67416a4ba11a2e1ece49a50cc8855f696c525cc0a7a038c5274');
      }
    }
  }
});

it('keeps the original path intact when a profile, callback or native kernel is unavailable', async () => {
  const [raw, shader, kernel] = await inputs;
  const cfg = compiler(raw, shader).CAVES_SETUP.$biome_winter;
  const grid = { W: 512, H: 256, data: new Float32Array(512 * 256).fill(1) };
  const state = { s: 42 };
  expect(caveWalker(kernel)!({ ...cfg, caveStrength: [.3, 1] }, grid, state)).toBe(false);
  expect(caveWalker({ ...kernel, cave_walk: () => 0 })!(cfg, grid, state)).toBe(false);
  expect(caveWalker({ ...kernel, cave_walk: () => { throw Error('unavailable'); } })!(cfg, grid, state)).toBe(false);
  expect(state.s).toBe(42);
  expect(grid.data.every(n => n === 1)).toBe(true);
  vi.stubGlobal('PHASE_HOOK', vi.fn());
  expect(caveWalker(kernel)).toBeUndefined();
});
