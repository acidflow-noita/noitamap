import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createServer, type ViteDevServer } from 'vite';
import { expect, it, vi } from 'vitest';
import { browserTelescopeSource, telescopeBrowserPlugin } from '../build_scripts/vite-telescope-browser';
import { NollaPrng } from '../src/worldgen/nolla';
import { NollaPrng as Equipment } from '../src/telescope/starting-equipment/rng.js';

const root = resolve(import.meta.dirname, '..');
const forks = ['noita-telescope', 'noita-telescope-vm'];
const directories = forks.map(fork => resolve(root, 'lib', fork, 'js'));
async function reference(folder: string): Promise<typeof NollaPrng> {
  const path = resolve(folder, 'nolla_prng.js');
  const { code } = await browserTelescopeSource(await readFile(path, 'utf8'), path);
  return (await import(/* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(code).toString('base64'))).NollaPrng;
}

it('shares one class and preserves both browser forks across signed draw boundaries', async () => {
  expect(Equipment).toBe(NollaPrng);
  for (const folder of directories) {
    const Rng = await reference(folder);
    const methods = (object: object) => Object.getOwnPropertyNames(object).sort();
    expect(methods(NollaPrng)).toEqual(methods(Rng));
    expect(methods(NollaPrng.prototype)).toEqual(methods(Rng.prototype));
    const old = new Rng(0), current = new NollaPrng(0);
    function compare(state: number) {
      current.Seed = old.Seed = state;
      if (old.Next() !== current.Next() || old.Seed !== current.Seed) throw Error('Draw mismatch at ' + state);
    }
    // Both sides of every 127773 quotient change in the signed/unsigned range.
    for (let i = -33615; i <= 33615; i++) {
      const center = i * 127773;
      compare(center - 1);
      compare(center);
      compare(center + 1);
    }
    for (const value of [-0, -1.1, 0.5, 2147483647, 2147483647.5, 0xffffffff, -0xffffffff, 2 ** 48, -(2 ** 49)]) {
      compare(value);
      current.SetRandomFromWorldSeed(value);
      old.SetRandomFromWorldSeed(value);
      expect(current.Seed).toBe(old.Seed);
      for (let j = 0; j < 24; j++) {
        expect(current.NextU()).toBe(old.NextU());
        expect(current.Random(-3, 9)).toBe(old.Random(-3, 9));
      }
      expect(current.Prev()).toBe(old.Prev());
      expect(current.Seed).toBe(old.Seed);
      expect(NollaPrng.Helper1(value)).toBe(Rng.Helper1(value));
    }
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => new NollaPrng(bad)).toThrow(RangeError);
    }
  }
});

it('keeps fractional coordinates, the zero-word correction, procedural rolls and distribution state', async () => {
  const Rng = await reference(directories[1]);
  const old = new Rng(0), current = new NollaPrng(0);
  for (const seed of [0, 1, 2, 3, 195331, 674809122, 0xffffffff, 0xffffffff + 28]) {
    const salt = seed ^ 0x93262e6f;
    for (const x of [-1.00001, -1, -0, 0, 1, 1.00001, 0.125, 200000]) {
      for (const y of [-102400, -102399.99999, -1, 0, 1, 102399.99999, 102400]) {
        const args = [seed, x - (salt & 4095), y - ((salt >>> 12) & 4095)] as const;
        expect(current.FirstPart(...args)).toEqual(old.FirstPart(...args));
        expect(current.ProceduralRandomStupid(...args)).toBe(old.ProceduralRandomStupid(...args));
        expect(current.ProceduralRandom(...args)).toBe(old.ProceduralRandom(...args));
        expect(current.ProceduralRandomi(...args, -15, 30)).toBe(old.ProceduralRandomi(...args, -15, 30));
        for (const sharpness of [0, 0.25, 1, 4]) {
          expect(current.RandomDistribution(-10, 15, 2, sharpness)).toBe(old.RandomDistribution(-10, 15, 2, sharpness));
          expect(current.RandomDistributionF(1.25, 3.5, 2, sharpness)).toBe(old.RandomDistributionF(1.25, 3.5, 2, sharpness));
        }
        expect(current.Seed).toBe(old.Seed);
      }
    }
  }
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(current.getDistribution(3, 1, 0)).toBe(old.getDistribution(3, 1, 0));
    expect(current.Seed).toBe(old.Seed);
    expect(log).toHaveBeenCalledTimes(2);
  } finally {
    log.mockRestore();
  }
});

async function browserGraph(shared: boolean) {
  const common = telescopeBrowserPlugin(directories);
  return createServer({
    root, configFile: false, logLevel: 'error',
    plugins: [{
      name: 'compare-gameplay-draws', enforce: 'pre',
      async transform(code, id, options) {
        const path = resolve(id);
        if (directories.some(dir => path === resolve(dir, 'nolla_prng.js'))) {
          if (!shared) return browserTelescopeSource(code, id);
          const hook = common.transform;
          if (typeof hook !== 'function') throw Error('Missing production generator transform');
          return hook.call(this, code, id, options);
        }
        if (directories.some(dir => ['gun_generation.js', 'spell_generator.js', 'spawn_functions.js']
            .some(name => path === resolve(dir, name)))) return browserTelescopeSource(code, id);
      },
    }],
    server: { middlewareMode: true, hmr: false, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true },
  });
}

async function gameplay(server: ViteDevServer, fork: string) {
  const load = (name: string) => server.ssrLoadModule('/lib/' + fork + '/js/' + name + '.js');
  const { appSettings } = await load('settings');
  appSettings.showEnemies = true;
  appSettings.date = { month: 12, day: 12 };
  const { NollaPrng: rng } = await load('nolla_prng');
  const gun = await load('gun_generation');
  const { WAND_TYPES } = await load('wand_config');
  const { spawnSwitch } = await load('spawn_functions');
  const { BIOME_SPAWN_FUNCTION_MAP: spawnMap } = await load('spawn_function_config');
  const results = [];
  for (const [seed, ng] of [[1, 0], [195331, 0], [0xffffffff, 7]]) {
    for (const type of ['wand_level_01', 'wand_unshuffle_06', 'wand_unshuffle_10']) {
      const def = WAND_TYPES[type];
      results.push(gun.generateGun(seed, ng, def.type, def.cost, def.level, def.force_unshuffle, -823.25, 452));
      results.push(gun.generateGunStandalone(seed, type));
    }
    const width = ng ? 64 : 70;
    const pixels = new Uint32Array(width * 48).fill(0xffd57917);
    const data = { pixels, heavenPixels: pixels, hellPixels: pixels };
    for (const biome of ['coalmine', 'excavationsite']) {
      for (const [index, row] of spawnMap[biome].entries()) {
        if (!['spawn_small_enemies', 'spawn_big_enemies'].includes(row?.funcName)) continue;
        for (let i = 0; i < 60; i++) {
          results.push(spawnSwitch(data, biome, index, seed, ng, -200 + 12 * i, 620 + i, true, {}, 'normal', true));
        }
      }
    }
  }
  return { results, rng };
}

it('uses one browser constructor across both forks with unchanged enemy and wand results', async () => {
  const baseline = await browserGraph(false), candidate = await browserGraph(true);
  try {
    const local = (await candidate.ssrLoadModule('/src/worldgen/nolla.ts')).NollaPrng;
    for (const fork of forks) {
      const expected = await gameplay(baseline, fork);
      const actual = await gameplay(candidate, fork);
      expect(actual.rng).toBe(local);
      expect(actual.rng).not.toBe(expected.rng);
      expect(actual.results.filter(Boolean).length).toBeGreaterThan(18);
      expect(isDeepStrictEqual(actual.results, expected.results), fork).toBe(true);
    }
  } finally {
    await Promise.all([baseline.close(), candidate.close()]);
  }
}, 30000);
