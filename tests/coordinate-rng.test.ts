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
