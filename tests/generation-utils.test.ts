import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { generationInputResolver } from '../build_scripts/vite-generation-inputs';
import { createBiomeFlags } from '../src/worldgen/biome-flags';
import { createBiomeLookup } from '../src/worldgen/biome-lookup';
import * as noise from '../src/worldgen/edge-noise';
import { createGenerationSettings } from '../src/worldgen/generation-settings';
import * as utils from '../src/worldgen/generation-utils';
import { NollaPrng } from '../src/worldgen/nolla';

const root = resolve(import.meta.dirname, '..');
const directories = ['noita-telescope', 'noita-telescope-vm'].map(name => resolve(root, 'lib', name, 'js'));
const entries = { biomes: [
  { color: '000001' }, { color: '000002', noise_biome_edges: 1 }, { color: '000003', fat_biome_edges: 1 },
  { color: '000004', noise_biome_edges: 0 }, { color: 'ff000002', noise_biome_edges: 0, extra: 9 },
  { color: '000005', fat_biome_edges: 0 }, { color: '000006' },
] };
const colors = { 1: 'a', 2: 'b', 3: 'c', 4: 'd', 5: 'a', 6: 'f' };
const flags = createBiomeFlags(JSON.stringify(entries));

afterEach(() => vi.useRealTimers());

// Run the reference algorithms with their own edge noise, modulo logic,
// mutable defaults and flags. Deliberately use different vertical bands.
function reference(full: boolean) {
  const folder = directories[full ? 1 : 0];
  const read = (name: string) => readFileSync(resolve(folder, name + '.js'), 'utf8')
    .replaceAll('\r\n', '\n').replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const source = read('utils');
  const part = (name: string) => {
    const match = source.match(new RegExp('function ' + name + '\\([\\s\\S]*?\\n\\}'));
    if (!match) throw new Error('Missing pinned function ' + name);
    return match[0];
  };
  const settings = read('settings').split('function updateSettingsFromUI')[0];
  const fragments = [
    read('edge_noise'), read('wobble_flags').replace(/await fetchSafeJson\([^)]+\)/, 'entries'),
    part('getWorldSize'), part('getWorldCenter'), part('getPWLimit'), part('getPWIndices'),
    part('getDateAndTime'), part('roundHalfOfEven'), part('roundRNGPos'), part('shuffleTable'), part('clamp'),
    full ? part('bandBiomeMap') : '',
    source.match(/const MATERIAL_CONTAINER_TYPES = \[[\s\S]*?\n\]/)?.[0],
    source.match(/const WAND_KEYS = \[[\s\S]*?function isDuplicateObject\([\s\S]*?\n\}/)?.[0],
    source.match(/const PROBE_X = [\s\S]*?const colorIneligible = [^\n]+/)?.[0],
    part('getBiomeAtWorldCoordinates'), part('getResolvedBiome'), settings,
    '({ appSettings, updateSettings, getWorldSize, getWorldCenter, getPWLimit, getPWIndices,',
    'roundHalfOfEven, roundRNGPos, shuffleTable, clamp, isDuplicateObject, biomeEdgeNoiseFlag,',
    'EDGE_NOISE, EDGE_SIGNS, ComputeMagicValueFromDoubles, GetTrueChunkPosIdAt, GetBiomeOffset,',
    'getBiomeAtWorldCoordinates, getResolvedBiome })',
  ];
  return runInNewContext(fragments.slice(0, -4).join('\n;\n') + '\n;\n' + fragments.slice(-4).join('\n'),
    { entries, BIOME_COLOR_TO_NAME: colors, WORLD_CHUNK_CENTER_Y: 14, CHUNK_SIZE: 512, Date });
}

it('resolves reviewed alias, relative and absolute paths with isolated mutable state', () => {
  const run = generationInputResolver(root, directories);
  const file = (name: string) => resolve(root, 'src/worldgen', name + '.ts').replaceAll('\\', '/');
  for (const [i, dir] of directories.entries()) {
    const edition = i ? 'full' : 'classic', alias = i ? 'noita-telescope-full-pixels/' : 'noita-telescope/';
    expect(run(alias + 'settings.js')).toBe(file(edition + '-settings'));
    expect(run('../utils.js', resolve(dir, 'gl', 'textures.js'))).toBe(file(edition + '-utils'));
    expect(run(resolve(dir, 'wobble_flags.js'))).toBe(file(edition + '-flags'));
    expect(run('./edge_noise.js', resolve(dir, 'utils.js'))).toBe(file('edge-noise'));
  }
  expect(generationInputResolver(root, [directories[1], directories[1]])('noita-telescope/utils.js')).toBe(file('full-utils'));
  expect(generationInputResolver(root, [resolve(root, 'lib/other/js')])('noita-telescope/utils.js')).toBeUndefined();
  expect(run('./settings.js', resolve(root, 'src/example.ts'))).toBeUndefined();
  expect(run('noita-telescope/settings.js?raw')).toBeUndefined();
});

it('keeps both settings objects and nested layers free of inherited options', () => {
  const a = createGenerationSettings(true), b = createGenerationSettings(true);
  const input = JSON.parse('{"__proto__":{"stale":true},"constructor":2,"renderLayers":{"__proto__":{"stale":true},"prototype":1}}');
  input.customField = 27;
  a.updateSettings(input);
  a.updateSettings(Object.create({ spellFlags: ['inherited'], renderLayers: { customArt: true } }));
  for (const object of [a.appSettings, a.appSettings.renderLayers]) {
    expect(Object.getPrototypeOf(object)).toBe(Object.prototype);
    for (const key of ['stale', 'prototype', '__proto__', 'constructor']) expect(Object.hasOwn(object as object, key)).toBe(false);
  }
  expect(a.appSettings.customField).toBe(27);
  expect(a.appSettings.spellFlags).toEqual([]);
  expect(b.appSettings.customField).toBeUndefined();
  expect(b.appSettings.renderLayers).not.toBe(a.appSettings.renderLayers);
});

for (const full of [false, true]) {
  it('preserves settings identity, dates, spell flags and renderer overrides, full = ' + full, () => {
    vi.useFakeTimers().setSystemTime(new Date(2026, 11, 24, 23, 59, 59));
    const before = reference(full), current = createGenerationSettings(full), settings = current.appSettings;
    expect(JSON.stringify(settings)).toBe(JSON.stringify(before.appSettings));
    for (const input of [
      { enableStaticPixelScenes: 'off', skipCosmeticScenes: true, customArt: true, spellFlags: [true, false] },
      { terrainRenderer: 'cpu', renderLayers: { customArt: true, atmosphere: true, secrets: false }, customArt: true },
      { terrainRenderer: 'gl', renderLayers: { pois: false }, spellFlags: null },
      { gameMode: 'nightmare', customField: 4, date: null, spellFlags: [] },
    ]) {
      vi.advanceTimersByTime(1100);
      before.updateSettings(input);
      current.updateSettings(input);
      expect(current.appSettings).toBe(settings);
      expect(JSON.stringify(settings)).toBe(JSON.stringify(before.appSettings));
    }
  });

  it('preserves signed ties, extreme coordinates and duplicate semantics, full = ' + full, () => {
    const before = reference(full);
    for (const value of [-1e8, -10000050, -1000005, -2.5, -1.5, -0.5, -0, 0, 0.5, 1.5, 2.5, 1000005, 10000050, 1e8]) {
      expect(utils.roundHalfOfEven(value)).toBe(before.roundHalfOfEven(value));
      expect(utils.roundRNGPos(value)).toBe(before.roundRNGPos(value));
      for (const ng of [false, true]) {
        expect(utils.getPWIndices(value, value, -1, 1, ng)).toEqual([...before.getPWIndices(value, value, -1, 1, ng)]);
        expect(utils.getPWLimit(ng)).toBe(before.getPWLimit(ng));
      }
    }
    const input = Array.from({ length: 16 }, (_, i) => i), copy = input.slice();
    utils.shuffleTable(input, new NollaPrng(195331));
    before.shuffleTable(copy, new NollaPrng(195331));
    expect(input).toEqual(copy);
    const points = [
      { type: 'wand', cards: ['a'], mana_max: 10, sprite: 'a' },
      { type: 'wand', cards: ['a'], mana_max: 10.01, sprite: 'b' },
      { type: 'wand', cards: ['a'], mana_max: 10.02, sprite: 'b' },
      { type: 'wand', cards: ['b'], mana_max: 10 }, { type: 'item', item: 'spell', spell: 'A' },
      { type: 'item', item: 'spell', spell: 'B' }, { type: 'item', item: 'jar', material: 'water' },
      { type: 'item', item: 'jar', material: 'oil' }, { type: 'item', item: 'pouch', material: 'oil' },
      { type: 'item', item: 'gold', amount: 5 }, { type: 'item', item: 'gold', amount: 10 },
    ].map(p => ({ ...p, x: 1, y: 2 }));
    for (const a of points) for (const b of points) {
      expect(utils.isDuplicateObject(a, b)).toBe(before.isDuplicateObject(a, b));
    }
  });

  it('matches scene and Wang probes at edges, corners and vertical boundaries, full = ' + full, () => {
    const before = reference(full), current = createBiomeLookup(full, colors, flags.byColor);
    expect(noise.EDGE_NOISE).toEqual([...before.EDGE_NOISE]);
    expect(noise.EDGE_SIGNS).toEqual([...before.EDGE_SIGNS]);
    for (const color of [1, 2, 3, 4, 7, 0xff000002]) {
      for (const name of ['noise_biome_edges', 'fat_biome_edges', 'extra', 'absent']) {
        expect(flags.biomeEdgeNoiseFlag(color, name)).toBe(before.biomeEdgeNoiseFlag(color, name));
      }
    }
    const boundaries = [-0x80000001, -0x80000000, -16773120, -35840, -32760, -17920,
      -7169, -7168, -7167.5, -512, -42, -1, -0.5, -0, 0, 0.5, 41, 41.9, 42, 470, 470.5, 471,
      511.5, 512, 17407, 17408, 17408.5, 17409, 32760, 35840, 16773120, 0x7fffffff, 0x80000000];
    for (const [ng, mode] of [[false, 'normal'], [true, 'normal'], [false, 'nightmare']] as const) {
      const width = utils.getWorldSize(ng, mode);
      const plane = (phase: number) => Uint32Array.from({ length: width * 48 },
        (_, i) => 0xff000000 + ((i % width + 2 * Math.floor(i / width) + phase) % 8));
      const map = { pixels: plane(0), heavenPixels: plane(1), hellPixels: plane(3) };
      expect(current.bandBiomeMap(map, 17408)).toBe(full ? map.hellPixels : map.pixels);
      function check(x: number, y: number, detail: boolean) {
        const label = [ng, mode, x, y, detail].join('/');
        if (!Object.is(noise.ComputeMagicValueFromDoubles(x, y), before.ComputeMagicValueFromDoubles(x, y))) {
          throw new Error('Simplex ' + label);
        }
        const site = [x, y, ng, detail, mode] as const;
        const offset = noise.GetBiomeOffset(...site), original = before.GetBiomeOffset(...site);
        if (!Object.is(offset.x, original.x) || !Object.is(offset.y, original.y) ||
          noise.GetTrueChunkPosIdAt(...site) !== before.GetTrueChunkPosIdAt(...site)) {
          throw new Error('Chunk offset ' + label);
        }
        const args = [map, x, y, ng, mode] as const;
        const a = current.getResolvedBiome(...args), b = before.getResolvedBiome(...args);
        if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error('Wang lookup ' + label);
        const c = current.getBiomeAtWorldCoordinates(...args, detail), d = before.getBiomeAtWorldCoordinates(...args, detail);
        if (JSON.stringify(c) !== JSON.stringify(d)) throw new Error('Scene lookup ' + label);
      }
      for (const x of boundaries) for (const y of boundaries) check(x, y, true);
      for (let i = 0; i < 2048; i++) {
        const x = ((i * 13) % 211 - 105) * 512 + (i & 511);
        const y = ((i * 37) % 145 - 62) * 512 + ((i * 23) & 511);
        check(x, y, i % 4 !== 0);
      }
    }
  });
}
