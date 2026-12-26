import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { caveWalker, tryNativeModifierGrid } from '../src/telescope/cave-walker';
import { sineTable } from '../src/telescope/terrain-cave-cache';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';
import { ComputeMagicValueFromDoubles } from '../lib/noita-telescope-vm/js/engine_resolve/simplex_noise.js';

const root = resolve(import.meta.dirname, '../lib/noita-telescope-vm/js');
const source = resolve(root, 'engine_resolve/bitmap_caves.js');
const texture = resolve(root, 'gl/engine_resources.js');
const inputs = Promise.all([readFile(source, 'utf8'), readFile(texture, 'utf8'),
  readFile('src/telescope/worldgen.wasm').then(raw => instantiateWorldKernel(Uint8Array.from(raw).buffer))]);
const seeds = [0, 1, 2, 3332, 195331, 1064400, 63343790, 491315506, 494368878, 786433191, 0x7ffffffe, 0x7fffffff,
  0x80000000, 0xfffffffd, 0xfffffffe, 0xffffffff, 1971178444, 1368797808];

function compiler(caves: string, shader: string, full: typeof tryNativeModifierGrid = () => false) {
  const helpers = shader.slice(shader.indexOf('export const SIN_HASH_MIN'), shader.indexOf('export function buildMatColorTable'));
  return new Function('ComputeMagicValueFromDoubles', 'tryNativeModifierGrid',
    (caves + '\n' + helpers).replace(/^import .*$/gm, '').replace(/^export /gm, '') +
    '\nreturn { buildSinHashAndGrids, generate, generateGridFromState, gridSeedFromWorldSeed, minstdSeedAndStep, CAVES_SETUP };'
  )(ComputeMagicValueFromDoubles, full);
}

afterEach(() => vi.unstubAllGlobals());

// Offline comparison against the installed release, SHA-256
// 808d2a0ab51ea0b46e9ad2aeb3327a4b0ce3feae04f32ba26326bf585b5779bd.
// The original x86 arithmetic ran under emulation for passes A-C and E.
// The spawn jitter used the original two draws. Structure
// placements used the declared counts and template flags, with no art loaded.
// Stop before the independent live RNG is read. This is a numeric oracle,
// not a prediction of the final contents of a running save.
it('retains the verified deterministic grids and outgoing states across 144 seeds', async () => {
  const sample = [491315506, 1, 786433191, 0, 2, 3332, 195331, 1064400, 63343790, 494368878,
    0x7ffffffe, 0x7fffffff, 0x80000000, 0xfffffffd, 0xfffffffe, 0xffffffff,
    ...Array.from({ length: 128 }, (_, i) => (Math.imul(13781743, i + 1) ^ 0x9eb74a72) >>> 0)];
  await checkGrids(sample, {
    _EMPTY_: 'deb771071807f27a92e58a783017bda3b53471114e3c9fa5a4d66442f0512bcb',
    $biome_winter: '3300dd2d3bee5abf38832d795f6b30ea94d6306bacb44d4edd2ec29def61cbc0',
    $biome_desert: 'd39d4a2e71925dee26dd05a67a23a17cbc62f2a980c21b57d3be5f0ac429e7b3',
    $biome_pyramid: '16d8271743502d94e89f1b45b8ea915ce94b6a2cab8f95752ab57bb3db5e185a',
  });
});

it('rounds the spawn and child probabilities to float32 at both decision boundaries', async () => {
  // Each of these seeds gives a different state if evaluated in double precision.
  const sample = [1971178444, 877971119, 2112511138, 302847970, 321773737, 1661198112, 830599056,
    1149284577, 1785782851, 1779851390, 1611115695, 60674956, 30337478, 590111969, 1368797808];
  await checkGrids(sample, {
    _EMPTY_: 'd754d43683fb25c8ffc35967c048a568286634ea2d77c4f3e6234a6200e12464',
    $biome_winter: '6672bb33dbac0d19bfdf588526d41db3531d496772d5743af7ce345dc0918a64',
    $biome_desert: '664940f8947581faad8cf82fdd99a2ca87f721236ab7d48759302b8c6ce1d5ee',
    $biome_pyramid: 'cd259e0b899090504ab6e967fdeb530455a9716724acc71f4fcf14b320e7dc7a',
  }, true);
});

async function checkGrids(sample: number[], expected: Record<string, string>, verifyFallback = false) {
  const [raw, shader, kernel] = await inputs;
  const ref = compiler((await browserTelescopeSource(raw, source))!.code, shader);
  const fallback = verifyFallback && { W: 512, H: 256, data: new Float32Array(512 * 256) };
  const grid = { W: 512, H: 256, data: new Float32Array(512 * 256) };
  const sums = Object.keys(expected).map(key => ({ key, hash: createHash('sha256') }));
  for (const seed of sample) {
    const initial = ref.minstdSeedAndStep(ref.gridSeedFromWorldSeed(seed));
    for (const { key, hash } of sums) {
      const state = { s: initial };
      expect(tryNativeModifierGrid(ref.CAVES_SETUP[key], grid, state, kernel)).toBe(true);
      const bytes = createHash('sha256').update(grid.data).digest('hex');
      if (fallback) {
        const random = { s: initial };
        fallback.data.fill(1);
        ref.generate(ref.CAVES_SETUP[key], fallback, random);
        expect(random.s, String(seed)).toBe(state.s);
        expect(createHash('sha256').update(fallback.data).digest('hex'), String(seed)).toBe(bytes);
      }
      hash.update([seed, state.s, bytes].join('/') + '\n');
    }
  }
  expect(Object.fromEntries(sums.map(({ key, hash }) => [key, hash.digest('hex')]))).toEqual(expected);
}

it('matches every final modifier byte and outgoing state through all five deterministic passes', async () => {
  const [raw, shader, kernel] = await inputs;
  const [caves, gpu] = await Promise.all([browserTelescopeSource(raw, source), browserTelescopeSource(shader, texture)]);
  const fallback = compiler(caves!.code, gpu!.code);
  const results: number[] = [];
  const current = compiler(caves!.code, gpu!.code, (cfg, grid, random) => {
    if (!tryNativeModifierGrid(cfg, grid, random, kernel)) return false;
    results.push(random.s);
    return true;
  });
  const outgoing: number[] = [];
  const reference = compiler(caves!.code, gpu!.code, (cfg, grid, random) => {
    fallback.generate(cfg, grid, random);
    outgoing.push(random.s);
    return true;
  });
  const table = sineTable();
  const split = compiler(caves!.code, gpu!.code);
  let js = 0, wasm = 0, firstPass = 0;
  for (const seed of seeds) {
    const start = performance.now();
    const expected = reference.buildSinHashAndGrids(seed, undefined, table);
    const middle = performance.now();
    const actual = current.buildSinHashAndGrids(seed, undefined, table);
    const after = performance.now();
    const previous = split.buildSinHashAndGrids(seed, caveWalker(kernel), table);
    firstPass += performance.now() - after;
    js += middle - start;
    wasm += after - middle;
    expect(results, String(seed)).toHaveLength(4);
    expect(results, String(seed)).toEqual(outgoing);
    expect(Buffer.compare(Buffer.from(previous.data.buffer), Buffer.from(expected.data.buffer)), String(seed)).toBe(0);
    expect(Buffer.compare(Buffer.from(actual.data.buffer), Buffer.from(expected.data.buffer)), String(seed)).toBe(0);
    results.length = outgoing.length = 0;
  }
  console.info('All modifier textures in ms', { js, firstPass, wasm, seeds: seeds.length });
});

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
  for (const changed of [{ doBeginningPaths: false }, { mountainCount: [0, 10] }, { blobCount: [0, 55] },
    { blobStrength: [1, 5] }, { structures: [{ countMin: 4, countMax: 3, templated: true }] }])
    expect(tryNativeModifierGrid({ ...cfg, ...changed }, grid, state, kernel)).toBe(false);
  expect(tryNativeModifierGrid(cfg, grid, state, { ...kernel, cave_grid: () => 0 })).toBe(false);
  expect(tryNativeModifierGrid(cfg, grid, state, { ...kernel, cave_grid: () => { throw Error(); } })).toBe(false);
  expect(state.s).toBe(42);
  expect(grid.data.every(n => n === 1)).toBe(true);
  vi.stubGlobal('PHASE_HOOK', vi.fn());
  expect(caveWalker(kernel)).toBeUndefined();
  expect(tryNativeModifierGrid(cfg, grid, state, kernel)).toBe(false);
});
