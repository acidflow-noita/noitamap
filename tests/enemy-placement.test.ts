import { markCompiledScan } from '../src/telescope/scene-corners';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createServer } from 'vite';
import { expect, it, vi } from 'vitest';
import { browserTelescopeSource, telescopeBrowserFilter } from '../build_scripts/vite-telescope-browser';
import { allowEnemySpawn, biomeDepth, placeEnemyGroup } from '../src/telescope/enemy-placement';
import { projectSpawns, visitProjection } from '../src/telescope/spawn-projection';
import * as kernel from '../src/telescope/world-kernel';

const root = resolve(import.meta.dirname, '..');
function column(width: number, x: number, rows: number[]) {
  const pixels = new Uint32Array(48 * width);
  for (const y of rows) pixels[y * width + width / 2 + x] = 0xffd57917;
  return pixels;
}

it.each([64, 70])('folds parallel worlds and spans disjoint biome rows for width %i', (width) => {
  const pixels = column(width, -1, [14, 15, 19]);
  for (const world of [-2, -1, 0, 1, 2]) {
    const x = world * width * 512 - 17;
    expect(biomeDepth(pixels, x, 0)).toBe(0);
    expect(biomeDepth(pixels, x, 768)).toBe(0.25);
    expect(biomeDepth(pixels, x, 2560)).toBe(Math.fround(5 / 6));
  }
});

it('keeps the inclusive Lua thresholds and the Mines open-path condition', () => {
  const data = { pixels: column(70, 0, [14, 15]) };
  for (const [name, base] of [
    ['spawn_small_enemies', 0.2],
    ['spawn_big_enemies', -0.1],
  ] as const) {
    expect(allowEnemySpawn(data, 'coalmine', name, 5, 0, base, true)).toBe(true);
    expect(allowEnemySpawn(data, 'coalmine', name, 5, 0, base + 0.001, true)).toBe(false);
    expect(allowEnemySpawn(data, 'coalmine', name, 5, 0, 0.95, false)).toBe(true);
    expect(allowEnemySpawn(data, 'coalmine_alt', name, 5, 0, 0.95, true)).toBe(true);
    expect(allowEnemySpawn(data, 'excavationsite', name, 5, 0, 0.95, false)).toBe(false);
  }
});

it('uses 1-based member indices and preserves entity offsets, repeated members and callback-specific spread', () => {
  const draws: number[][] = [],
    placements: unknown[][] = [];
  const rng = {
    Seed: 0,
    SetRandomSeed: (...args: number[]) => {
      draws.push(args);
    },
    Next: () => 0,
  };
  const emit = (...args: unknown[]) => placements.push(args);
  const choice = { entities: ['a/frog.xml', { entity: 'a/bat.xml', min_count: 2, offset_y: -2 }] };
  placeEnemyGroup(rng, 82, 30, 50, choice, 'coalmine_alt', 'spawn_small_enemies', emit);
  expect(draws).toEqual([
    [82, 31, 50],
    [82, 32, 51],
    [82, 32, 52],
  ]);
  expect(placements).toEqual([
    ['a/frog.xml', 26, 50, false],
    ['a/bat.xml', 26, 48, false],
    ['a/bat.xml', 26, 48, false],
  ]);
  placeEnemyGroup(rng, 82, 30, 50, { entity: 'a/trap.xml', offset_x: 2 }, 'crypt', 'spawn_unique_enemy', emit);
  expect(placements.at(-1)).toEqual(['a/trap.xml', 32, 50, true]);
  placeEnemyGroup(rng, 82, 30, 50, { entity: 'a/frog.xml' }, 'coalmine', 'spawn_unique_enemy2', emit);
  expect(placements.at(-1)).toEqual(['a/frog.xml', 26, 46, true]);
});

// Developer game samples from the December 12 runs. These are the original
// camera-bound load requests, before physics moves the spawned entities.
it.each(['noita-telescope', 'noita-telescope-vm'])(
  'matches native enemy callbacks through the shipped %s adapter',
  async (fork) => {
    const dir = resolve(root, 'lib', fork, 'js');
    const file = resolve(dir, 'spawn_functions.js');
    const code = await readFile(file, 'utf8');
    expect(telescopeBrowserFilter.test(file)).toBe(true);
    await expect(browserTelescopeSource(code + '\n// changed', file)).rejects.toThrow(
      'Review changed Telescope enemy',
    );
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'error',
      plugins: [
        {
          name: 'probe-enemy-placement',
          enforce: 'pre',
          transform(source, id) {
            if (resolve(id) === file || resolve(id) === resolve(dir, 'nolla_prng.js')) return browserTelescopeSource(source, id);
          },
        },
      ],
      server: { middlewareMode: true, hmr: false, watch: null, ws: false },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      const load = (name: string) => server.ssrLoadModule('/lib/' + fork + '/js/' + name + '.js');
      const { appSettings } = await load('settings');
      appSettings.showEnemies = true;
      appSettings.date = { month: 12, day: 12 };
      const { spawnSwitch, getSpawnFunctionIndex, backgroundFunctions, placementFunctions } = await load('spawn_functions');
      const { BIOME_SPAWN_FUNCTION_MAP } = await load('spawn_function_config');
      const { NollaPrng } = await load('nolla_prng');
      const { BIOME_ENEMY_MAP } = await load('enemy_config');
      const bytes = Uint8Array.from(await readFile(resolve(root, 'src/telescope/worldgen.wasm')));
      const active = vi.spyOn(kernel, 'worldKernel').mockReturnValue(await kernel.instantiateWorldKernel(bytes.buffer));
      try {
        // Run actual pinned callbacks, including the zero-result rolls that
        // disappear from the projected stream. Keep seams and mixed groups
        // on the original path and compare all output in insertion order.
        let native = 0, delegated = 0;
        for (const [seed, ng, pw] of [[195331, 0, 0], [0xffffffff, 7, -1], [0, 0, 1]]) {
          const width = ng ? 64 : 70, dx = pw * (width * 512 - (ng ? 8 : 0));
          const plane = new Uint32Array(width * 48).fill(1);
          const compiled = fork.endsWith('-vm') && !ng;
          for (const biome of ['the_end', 'the_sky', 'vault', 'snowcastle', 'crypt', 'fungicave', 'wandcave', 'rainforest']) {
            const data = { pixels: plane, heavenPixels: plane, hellPixels: plane };
            const rows: number[] = [];
            const table = BIOME_SPAWN_FUNCTION_MAP[biome];
            for (const [idx, row] of table.entries()) {
              if (!row || row.active === false) continue;
              const extra = compiled && ['spawn_scorpions', 'spawn_robots', 'spawn_unique_enemy2', 'spawn_nest'].includes(row.funcName);
              const vertical = compiled && ['the_end', 'the_sky'].includes(biome) &&
                ['spawn_heart', 'spawn_potions', 'spawn_wands', 'spawn_potion_altar'].includes(row.funcName);
              if (!extra && !vertical && !['spawn_small_enemies', 'spawn_big_enemies'].includes(row.funcName)) continue;
              for (let i = 0; i < 200; i++) rows.push(0, 10 + (i % 40) * 10, 110 + i, idx);
            }
            if (!rows.length) continue;
            const packet = { biomes: [biome], rows: Int32Array.from(rows) };
            const args = [packet, data, pw, !!ng, [], fork.endsWith('-vm'), false, { 1: biome },
              BIOME_SPAWN_FUNCTION_MAP, backgroundFunctions, placementFunctions] as const;
            const reference = projectSpawns(...args)!;
            if (compiled) markCompiledScan(data);
            const fast = projectSpawns(...args, { seed, ng, lists: BIOME_ENEMY_MAP })!;
            const collect = (projection: typeof fast, band: number) => {
              const result: unknown[] = [];
              visitProjection(projection, band, dx, band * 24570, site => {
                if (site.enemies) {
                  const fn = table[site.spawnFunctionIndex].funcName;
                  if (!site.direct || (biome === 'snowcastle' && ['spawn_small_enemies', 'spawn_big_enemies'].includes(fn)))
                    throw Error('Bypassed conditional callback');
                  native++;
                } else if (projection === fast) delegated++;
                const group = site.enemies ?? spawnSwitch(data, biome, site.spawnFunctionIndex, seed, ng,
                  site.x, site.y, true, {}, 'normal', true);
                if (group) result.push(group);
              });
              return result;
            };
            for (const band of [-1, 0, 1]) expect(collect(fast, band)).toStrictEqual(collect(reference, band));
          }
        }
        expect(native).toBeGreaterThan(1000);
        expect(delegated).toBeGreaterThan(100);
      } finally { active.mockRestore(); }
      // Every omitted callback must return no placement and leave the RNG
      // untouched. The full-pixel fork's background sprites still dispatch.
      const draw = vi.spyOn(NollaPrng.prototype, 'Next');
      const omitted = new Set<string>();
      try {
        for (const biome of Object.keys(BIOME_SPAWN_FUNCTION_MAP)) {
          for (const [i, row] of BIOME_SPAWN_FUNCTION_MAP[biome].entries()) {
            if (!row || row.active === false || !row.funcName ||
                backgroundFunctions.has(row.funcName) || placementFunctions.has(row.funcName)) continue;
            omitted.add(row.funcName);
            for (const [ng, mode] of [[0, 'normal'], [7, 'normal'], [0, 'nightmare']]) {
              expect(spawnSwitch({}, biome, i, 195331, ng, 150, 620, false, {}, mode, true)).toBeFalsy();
            }
          }
        }
        expect(omitted.has('spawn_props')).toBe(true);
        expect(draw).not.toHaveBeenCalled();
      } finally {
        draw.mockRestore();
      }
      function sample(
        seed: number,
        biome: string,
        x: number,
        y: number,
        rows: number[],
        big = false,
        open = true,
      ) {
        const pixels = column(70, Math.floor(x / 512), rows);
        const index = getSpawnFunctionIndex(biome, big ? 0x800000 : 0xff0000);
        return spawnSwitch({ pixels }, biome, index, seed, 0, x, y, true, {}, 'normal', true, open)?.items;
      }
      const regular = 786433191,
        daily = 674809122;
      expect(sample(daily, 'coalmine', 215, 377, [14, 15])).toEqual([
        { type: 'entity', entity: 'zombie_weak', x: 220, y: 382 },
      ]);
      expect(sample(regular, 'coalmine_alt', -995, 897, [15])).toEqual(
        Array(2).fill({ type: 'entity', entity: 'miner_weak', x: -990, y: 902 }),
      );
      const legs = sample(regular, 'coalmine', 665, 767, [14, 15]);
      expect(legs.map((p: any) => [p.entity, p.y])).toEqual([
        ['longleg', 772],
        ['longleg', 772],
      ]);
      expect(legs[0].x).toBeCloseTo(673.15002346039, 8);
      expect(legs[1].x).toBeCloseTo(667.82115077972, 8);
      expect(sample(regular, 'coalmine', -245, 577, [15])).toBeUndefined();
      expect(sample(regular, 'coalmine', -245, 577, [15], false, false)).toHaveLength(2);
      expect(sample(regular, 'excavationsite', 955, 1777, [17, 18], true)).toBeUndefined();
      const pair = sample(daily, 'excavationsite', 255, 2097, [17, 18], true);
      expect(pair.map((p: any) => p.entity)).toEqual(['miner', 'shotgunner']);
      expect(pair[0].x).toBeCloseTo(262.42343854904, 8);
      expect(pair[0].y).toBeCloseTo(2104.423438549, 8);
      expect(pair[1].x).toBeCloseTo(258.73139500618, 8);
      expect(pair[1].y).toBeCloseTo(2100.7313950062, 8);
      // Both world bands use the_end.lua. The right trap moves by -1
      // before selection, +5 for the spawn centre, then +2 from the table entry.
      for (const biome of ['the_end', 'the_sky']) {
        const y = biome === 'the_end' ? 20480 : -20480;
        const index = getSpawnFunctionIndex(biome, 0xff8000);
        const result = spawnSwitch({}, biome, index, regular, 0, 100, y, true, {}, 'normal', true);
        expect(result.items).toEqual([{ type: 'entity', entity: 'arrowtrap_right', x: 106, y: y + 5 }]);
      }
    } finally {
      await server.close();
    }
  },
  15000,
);
