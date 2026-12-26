import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { ComputeMagicValueFromDoubles } from '../lib/noita-telescope-vm/js/engine_resolve/simplex_noise.js';
import * as caves from '../src/worldgen/terrain/bitmap-caves';
import { generateCaves, nextCaveState, type CaveGrid } from '../src/worldgen/terrain/cave-walk';
import { caveWalker, tryNativeModifierGrid } from '../src/telescope/cave-walker';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';

const seeds = [0, 1, 2, 195331, 786433191, 0x7ffffffe, 0x7fffffff, 0x80000000, 0xfffffffd, 0xffffffff,
  1971178444, 877971119, 2112511138, 1368797808];
const keys = Object.keys(caves.CAVES_SETUP);

// Use the pinned browser corrections for the two float32 decisions and
// branch count. Loading raw upstream would test a different generator.
async function reference() {
  const file = resolve(import.meta.dirname, '../lib/noita-telescope-vm/js/engine_resolve/bitmap_caves.js');
  const source = await browserTelescopeSource(await readFile(file, 'utf8'), file);
  return new Function('ComputeMagicValueFromDoubles', 'tryNativeModifierGrid',
    source!.code.replace(/^import .*$/gm, '').replace(/^export /gm, '') +
    '\nreturn { generate, getModifierGrid, gridSeedFromWorldSeed, bitmapNoiseNodeOffset, minstdSeedAndStep, sampleModifier, CAVES_SETUP };'
  )(ComputeMagicValueFromDoubles, () => false);
}

function blank(): CaveGrid {
  return { W: 512, H: 256, data: new Float32Array(512 * 256).fill(1), node94: 2560 };
}
const equalPixels = (a: CaveGrid, b: CaveGrid) => Buffer.from(a.data.buffer).equals(Buffer.from(b.data.buffer));
afterEach(() => vi.unstubAllGlobals());

it('advances signed and unsigned cave states through the full integer range', () => {
  function verify(seed: number) {
    const draw = (seed * 16807) % 2147483647;
    const expected = draw <= 0 ? draw + 2147483647 : draw;
    if (nextCaveState(seed) !== expected) throw Error('Changed cave draw at ' + seed);
  }
  for (const seed of seeds) { verify(seed); verify(-seed); }
  for (let i = 0; i < 65536; i++) {
    const seed = Math.imul(i, 0x93262e6f);
    verify(seed); verify(seed >>> 0);
  }
});

it('matches every cave word and outgoing RNG state for all four profiles, including the native and split paths', async () => {
  const prior = await reference();
  const kernel = await instantiateWorldKernel(Uint8Array.from(await readFile('src/telescope/worldgen.wasm')).buffer);
  const walk = caveWalker(kernel);
  expect(caves.CAVES_SETUP).toEqual(prior.CAVES_SETUP);
  for (const seed of seeds) {
    expect(caves.gridSeedFromWorldSeed(seed)).toBe(prior.gridSeedFromWorldSeed(seed));
    expect(caves.bitmapNoiseNodeOffset(seed)).toBe(prior.bitmapNoiseNodeOffset(seed));
    const begin = prior.minstdSeedAndStep(prior.gridSeedFromWorldSeed(seed));
    expect(caves.minstdSeedAndStep(caves.gridSeedFromWorldSeed(seed))).toBe(begin);
    for (const key of keys) {
      const label = key + ' ' + seed;
      const cfg = caves.CAVES_SETUP[key];
      const expected = blank(), refState = { s: begin };
      prior.generate(prior.CAVES_SETUP[key], expected, refState);
      for (const method of ['fallback', 'split', 'native']) {
        const actual = blank(), state = { s: begin };
        if (method === 'native') {
          actual.data.fill(0);
          expect(tryNativeModifierGrid(cfg, actual, state, kernel)).toBe(true);
        } else generateCaves(cfg, actual, state, method === 'split' ? walk : undefined);
        expect(state.s, label + ' ' + method).toBe(refState.s);
        expect(equalPixels(actual, expected), label + ' ' + method).toBe(true);
      }
    }
  }
}, 30000);

it('wraps negative fractions and keeps only the two most recently inserted seed sets', async () => {
  const prior = await reference();
  const key = keys[0], first = caves.getModifierGrid(31337, key)!;
  expect(caves.getModifierGrid(31337, 'constructor')).toBeNull();
  expect(caves.getModifierGrid(31337, '__proto__')).toBeNull();
  expect(caves.getModifierGrid(31337, 'unknown')).toBeNull();
  for (const seed of [31337, 19283, 1]) {
    for (const name of keys) {
      const actual = caves.getModifierGrid(seed, name)!;
      expect(caves.getModifierGrid(seed, name)).toBe(actual);
      expect(equalPixels(actual, prior.getModifierGrid(seed, name))).toBe(true);
      for (let i = -100; i < 100; i++) {
        const x = i * 500.5, y = (i * 1001 % 6100) - .125;
        expect(caves.sampleModifier(actual, x, y)).toBe(prior.sampleModifier(actual, x, y));
      }
    }
    if (seed === 19283) expect(caves.getModifierGrid(31337, key)).toBe(first);
  }
  expect(caves.getModifierGrid(31337, key)).not.toBe(first);
});

it('retains the tracer call sequence without entering the native grid path', async () => {
  const prior = await reference();
  const key = '$biome_pyramid', seed = 81234;
  const trace = (make: () => CaveGrid) => {
    const phases: string[] = [], stamps: string[] = [], places: unknown[] = [];
    vi.stubGlobal('PHASE_HOOK', (phase: string) => phases.push(phase));
    vi.stubGlobal('STAMP_HOOK', (...args: unknown[]) => stamps.push(args.join('/')));
    vi.stubGlobal('PLACE_TRACE', places);
    vi.stubGlobal('S8VARIANT', 1);
    const grid = make();
    return { phases, stamps, places, grid };
  };
  const expected = trace(() => prior.getModifierGrid(seed, key));
  const actual = trace(() => caves.getModifierGrid(seed, key)!);
  expect(actual.phases).toEqual(['A', 'B', 'C']);
  expect(actual.places).toEqual(expected.places);
  expect(actual.stamps).toEqual(expected.stamps);
  expect(equalPixels(actual.grid, expected.grid)).toBe(true);
});
