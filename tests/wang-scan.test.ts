import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as kernel from '../src/telescope/world-kernel';
import { tryWangScan } from '../src/telescope/wang-scan';
import { packWorkerSpawns, unpackWorkerSpawns } from '../src/telescope/worker-spawns';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { tileToWorldCoordinates } from '../lib/noita-telescope-vm/js/utils.js';
import { BIOME_SPAWN_FUNCTION_MAP } from '../lib/noita-telescope-vm/js/spawn_function_config.js';

async function install() {
  const bytes = await readFile(resolve(import.meta.dirname, '../src/telescope/worldgen.wasm'));
  const active = await kernel.instantiateWorldKernel(Uint8Array.from(bytes).buffer);
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(active);
}
afterEach(() => vi.restoreAllMocks());

it.each([[0, 'normal'], [7, 'normal'], [0, 'nightmare']] as const)(
  'matches every marker in order for level %i and mode %s', async (ngPlus, mode) => {
    await install();
    const { layers } = await generate({ seed: 786433191, ngPlus, gameMode: mode });
    const { prescanSpawnFunctions } = await import('../lib/noita-telescope-vm/js/poi_scanner.js');
    const reference = packWorkerSpawns(prescanSpawnFunctions(layers, ngPlus > 0, mode));
    const actual = tryWangScan(layers, ngPlus > 0, mode, BIOME_SPAWN_FUNCTION_MAP, tileToWorldCoordinates);
    if (Array.isArray(reference) || !actual) throw Error('Missing packed scan');
    expect(actual.biomes).toEqual(reference.biomes);
    expect(actual.rows.length).toBeGreaterThan(120000);
    expect(Buffer.from(actual.rows.buffer).equals(Buffer.from(reference.rows.buffer))).toBe(true);
  }, 20000);

it('resolves hash collisions, inactive duplicate entries and Mines contacts while preserving input views', async () => {
  await install();
  const a = 0x123456;
  const bucket = (color: number) => Math.imul(
    (color >>> 16) | (color & 0xff00) | ((color & 255) << 16), 0x9e3779b1) >>> 23;
  let b = a + 1;
  while (bucket(a) !== bucket(b)) b++;
  const table = {
    coalmine: [{ color: 0 }, { color: a, active: false }, { color: a }, { color: 0xffffff }, { color: b }],
    other: [{ color: b }],
  };
  const width = 4, mapH = 2;
  const buffer = new Uint8Array(3 * width * (4 + mapH) + 2).subarray(1, -1);
  const mineContacts = new Uint8Array(width * (4 + mapH));
  for (const [i, color] of [a, 0, 0xffffff, 0xdeadbe, b, b, a, 0].entries()) {
    buffer.set([color >>> 16, color >>> 8, color], (4 * width + i) * 3);
  }
  mineContacts[4 * width + 4] = 1;
  const base = { width, mapH, minX: 0, minY: 0, buffer };
  const layers = [{ ...base, biomeName: 'coalmine', mineContacts }, { ...base, biomeName: 'other' }];
  const before = structuredClone(layers);
  const run = () => tryWangScan(layers, false, 'normal', table, () => ({ x: -50, y: -750 }))!;
  const first = run();
  expect(first.biomes).toEqual(['coalmine', 'other']);
  expect(Array.from(first.rows)).toEqual([
    0, -50, -750, 1, -1, -50, -740, 4, 0, -40, -740, 4, 0, -30, -740, 1,
    1, -50, -740, 0, 1, -40, -740, 0,
  ]);
  expect(unpackWorkerSpawns(first)[1].openPath).toBe(true);
  table.coalmine[1].color = b;
  const second = run();
  expect(second.rows[3]).toBe(2);
  expect(first.rows[3]).toBe(1);
  expect(layers).toEqual(before);
});

it('skips only grayscale groups without matching markers, including partial tails and row crossings', async () => {
  await install();
  const gray = 0x575757, colors = [0x585757, 0x575857, 0x575758];
  const width = 7, mapH = 3, cells = width * mapH;
  const run = (pixels: number[], palette: number[]) => {
    const buffer = new Uint8Array(3 * (cells + 4 * width));
    for (const [i, rgb] of pixels.entries()) buffer.set([rgb >>> 16, rgb >>> 8, rgb], 12 * width + i * 3);
    return tryWangScan([{ biomeName: 'test', width, mapH, buffer, minX: 0, minY: 0 }], false, 'normal',
      { test: palette.map(color => ({ color })) }, () => ({ x: -5, y: 42 }))!.rows;
  };
  const plain = Array.from({ length: cells }, (_, i) => (i * 13 % 256) * 0x010101);
  expect(run(plain, colors)).toHaveLength(0);
  for (let i = 0; i < cells; i++) {
    const expected = [-5 + (i % width) * 10, 42 + Math.floor(i / width) * 10];
    for (const [index, color] of colors.entries()) {
      const pixels = plain.slice();
      pixels[i] = color;
      expect(Array.from(run(pixels, colors))).toEqual([0, ...expected, index]);
    }
  }
  plain[5] = gray;
  expect(Array.from(run(plain, [gray]))).toEqual([0, 45, 42, 0]);
});

it('declines missing modules, unsupported tables, truncated pixels and unsafe coordinate ranges', async () => {
  const table = { sample: [{ color: 1 }] };
  const run = (x = 0, bytes = 30) => tryWangScan([
    { biomeName: 'sample', minX: 0, minY: 0, width: 2, mapH: 1, buffer: new Uint8Array(bytes) },
  ], false, 'normal', table, () => ({ x, y: 0 }));
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(undefined);
  expect(run()).toBeUndefined();
  await install();
  expect(run()?.rows).toEqual(new Int32Array());
  expect(run(0, 29)).toBeUndefined();
  for (const x of [0.5, -0, 0x7fffffff, -Infinity, NaN]) expect(run(x)).toBeUndefined();
  table.sample = Array(256).fill({ color: 1 });
  expect(run()).toBeUndefined();
});
