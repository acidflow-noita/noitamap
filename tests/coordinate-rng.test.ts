import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { browserTelescopeSource, telescopeBrowserFilter } from '../build_scripts/vite-telescope-browser';
import { NollaPrng as LocalRng } from '../src/telescope/starting-equipment/rng.js';

// Independent seed/draw vectors derived from Noita 9dbd52c (0x485890,
// 0x485974, 0xdfde89, 0xdfdf3d, 0x8720c0, 0x485b10). The first two
// are secondary seeds at x + 45, y - 2123 in the heart spawn callback.
function verifyGenerator(Rng: typeof LocalRng) {
  const rng = new Rng(0);
  for (const [seed, x, y, upper, state, draw] of [
    [674809122, -924, -494, 100, 1642650371, 99],
    [674809122, -911, -494, 100, 574539592, 56],
    [2498560, -159, 0, 2000, 1251282518, 1999],
  ]) {
    expect(rng.FirstPart(seed, x, y).f).toBe(0);
    rng.SetRandomSeed(seed, x, y);
    expect(rng.Seed).toBe(state);
    expect(rng.Random(1, upper)).toBe(draw);
  }
  const seed = 674809122, salt = seed ^ 0x93262e6f;
  expect(rng.FirstPart(seed, -(salt & 4095), -((salt >>> 12) & 4095))).toEqual({ e: 0, f: 0 });
}

it('preserves zero coordinate words in the equipment and sky generator', () => verifyGenerator(LocalRng));

it.each(['noita-telescope', 'noita-telescope-vm'])('matches the game on zero inputs in the %s browser wrapper', async fork => {
  const path = resolve(import.meta.dirname, '../lib', fork, 'js/nolla_prng.js');
  expect(telescopeBrowserFilter.test(path)).toBe(true);
  const source = await readFile(path, 'utf8');
  const transformed = await browserTelescopeSource(source, path);
  const { NollaPrng } = await import(/* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(transformed.code).toString('base64'));
  verifyGenerator(NollaPrng);
  await expect(browserTelescopeSource(source + '\n', path)).rejects.toThrow('Review changed Telescope coordinate seeding');
});

it.each(['noita-telescope', 'noita-telescope-vm'])('preserves the BigInt sequence and signed coordinate boundaries for %s', async fork => {
  const path = resolve(import.meta.dirname, '../lib', fork, 'js/nolla_prng.js');
  const source = await readFile(path, 'utf8');
  const load = (code: string) => import(/* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const { NollaPrng } = await load((await browserTelescopeSource(source, path)).code);
  const { NollaPrng: Original } = await load(source.replace(/let ([ef]) = r \? \(r & 0xffffffff\) >>> 0 : 2;/g, 'let $1 = r >>> 0;'));
  const original = new Original(0), optimized = new NollaPrng(0);
  function next(seed: number) {
    original.Seed = optimized.Seed = seed;
    if (optimized.Next() !== original.Next() || optimized.Seed !== original.Seed)
      throw new Error('Different integer update for ' + seed);
  }
  for (const seed of [0, -0, 1, -1.1, 2147483647, 2147483647.5, 4294967295, -4294967295, 2 ** 48, -(2 ** 49)]) next(seed);
  // Every quotient boundary inside the 32-bit range, in both directions.
  for (let i = -33615; i <= 33615; i++) {
    next(i * 127773 - 1);
    next(i * 127773);
    next(i * 127773 + 1);
  }
  for (const seed of [0, 195331, 674809122, 0xffffffff]) {
    const salt = seed ^ 0x93262e6f;
    for (const x of [-1.00001, -1, -0, 0, 1, 1.00001, 0.125, 200000])
      for (const y of [-102400, -102399.99999, -1, 0, 1, 102399.99999, 102400]) {
        const px = x - (salt & 4095), py = y - ((salt >>> 12) & 4095);
        original.SetRandomSeed(seed, px, py);
        optimized.SetRandomSeed(seed, px, py);
        expect(optimized.Seed).toBe(original.Seed);
        expect(optimized.NextU()).toBe(original.NextU());
      }
  }
  // SetRandomFromWorldSeed halves the inclusive high range, so the
  // modulus itself does not begin at the fixed point.
  optimized.SetRandomFromWorldSeed(2147483647);
  expect(optimized.Next()).not.toBe(1);
  for (const seed of [0, 4294967294, 4294967295]) {
    optimized.SetRandomFromWorldSeed(seed);
    for (let i = 0; i < 100; ++i) expect(optimized.Next()).toBe(1);
  }
});
