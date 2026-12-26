import { expect, it } from 'vitest';
import { resolve } from 'node:path';
import * as classic from '../src/worldgen/classic-biomes';
import * as full from '../src/worldgen/full-biomes';
import * as classicPools from '../src/worldgen/classic-pools';
import * as fullPools from '../src/worldgen/full-pools';
import * as legacy from '../lib/noita-telescope/js/generator_config.js';
import * as detailed from '../lib/noita-telescope-vm/js/generator_config.js';
import * as legacyScenes from '../lib/noita-telescope/js/pixel_scene_config.js';
import * as detailedScenes from '../lib/noita-telescope-vm/js/pixel_scene_config.js';
import { generationInputResolver } from '../build_scripts/vite-generation-inputs';

// Include top-level aliases, key order and repeated references inside the
// data. A JSON round trip alone hides a split shared scene or a reordered set.
function signature(ns: object) {
  const seen = new Map<object, number>();
  return JSON.stringify(Object.fromEntries(Object.entries(ns).sort(([a], [b]) => a.localeCompare(b))), (_, v) => {
    if (!v || typeof v !== 'object') return v;
    if (seen.has(v)) return '@' + seen.get(v);
    seen.set(v, seen.size);
    return v instanceof Set ? [...v] : v;
  });
}

it.each([
  ['classic', classic, legacy, classicPools, legacyScenes],
  ['full', full, detailed, fullPools, detailedScenes],
] as const)('preserves every %s biome and ordered room roll', (_, data, before, scenes, reference) => {
  for (const [left, right] of [[data, before], [scenes, reference]] as const) {
    expect(Object.keys(left).sort()).toEqual(Object.keys(right).sort());
    expect({ ...left }).toStrictEqual({ ...right });
    expect(signature(left)).toBe(signature(right));
  }
});

it('isolates all mutable layout and scene tables between scanners', () => {
  const collect = (data: object, seen = new Set<object>()) => {
    if (seen.has(data)) return seen;
    seen.add(data);
    for (const value of Object.values(data)) if (value && typeof value === 'object') collect(value, seen);
    return seen;
  };
  const a = collect([classic.GENERATOR_CONFIG, classicPools]);
  const b = collect([full.GENERATOR_CONFIG, fullPools]);
  expect([...a].some(x => b.has(x))).toBe(false);
  expect(classic.GENERATOR_CONFIG.lake_deep.enabled).toBe(false);
  expect(full.GENERATOR_CONFIG.lake_deep.enabled).toBe(true);
  expect(full.GENERATOR_CONFIG.hills_tower).toBeDefined();
  expect(classic.GENERATOR_CONFIG.hills_tower).toBeUndefined();
});

it('resolves catalogues only inside the selected generator roots', () => {
  const root = resolve(import.meta.dirname, '..');
  const base = resolve(root, 'lib/noita-telescope/js');
  const vm = resolve(root, 'lib/noita-telescope-vm/js');
  const resolver = generationInputResolver(root, [base, vm]);
  const art = resolve(root, 'src/worldgen/classic-art.ts'), store = './classic-scene-data';
  expect(resolver(store, art)).toBeUndefined();
  expect(generationInputResolver(root, [vm])(store, art)).toBe(resolve(root, 'src/worldgen/full-scene-data.ts').replaceAll('\\', '/'));
  const custom = resolve(root, 'custom/js');
  const special = generationInputResolver(root, [custom, vm]);
  expect(special(store, art)).toBe(custom.replaceAll('\\', '/') + '/pixel_scene_generation.js');
  expect(special(store, resolve(root, 'other.ts'))).toBeUndefined();
  for (const [source, target] of [['generator_config', 'biomes'], ['pixel_scene_config', 'pools'], ['pixel_scene_generation', 'scenes']]) {
    const file = source + '.js';
    const path = (mode: string) => resolve(root, 'src/worldgen', mode + '-' + target + '.ts').replaceAll('\\', '/');
    expect(resolver('noita-telescope/' + file)).toBe(path('classic'));
    expect(resolver('noita-telescope-full-pixels/' + file)).toBe(path('full'));
    expect(resolver('./' + file, resolve(vm, 'pixel_scene_generation.js'))).toBe(path('full'));
    expect(resolver(resolve(base, file))).toBe(path('classic'));
    expect(generationInputResolver(root, [vm])('noita-telescope/' + file)).toBe(path('full'));
    expect(resolver('./' + file, resolve(root, 'unrelated/entry.js'))).toBeUndefined();
  }
});
