import { afterEach, expect, it, vi } from 'vitest';
import { OptionalCacheDatabase } from '../src/telescope/cache-storage';
import { packGenerationPage, unpackGenerationPage } from '../src/telescope/generation-page';
import { readGenerationCache, writeGenerationCache } from '../src/telescope/generation-cache-records';
import { generationCacheDB } from './helpers/generation-cache-db';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const world = '-1,0';
function entry(i: number) {
  const x = i - 17600, y = i / 7, id = 'd-pw_-1_0_enemies_' + x + '_' + Math.round(y) + '_' + i;
  const cx = x - 0.25, cy = y + .64;
  const child = { type: 'entity', entity: i % 4 ? 'zombie' : 'hämy', x: cx, y: cy,
    id: 'd-' + id + '_item_entity_' + Math.round(cx) + '_' + Math.round(cy) + '_0' };
  const row = { type: 'enemies', items: [child], x, y, biome: 'coalmine' };
  return i % 3 ? { ...row, id } : { ...row, originalBiome: 'snow', originalX: -0, originalY: -64125.2, id };
}
function scene(i: number) {
  return { x: -i * 10, y: i * .25, width: 16, height: 18, name: 'altar', key: 'general/altar',
    variantKey: i % 2 ? 'biome=vault' : 'color=2', imgData: null };
}
const snapshot = (count: number) => ({
  cacheKey: 'example', timestamp: 11, poisByPW: { [world]: Array.from({ length: count }, (_, i) => entry(i)) },
  pixelScenesByPW: { [world]: Array.from({ length: count }, (_, i) => scene(i)) },
});

it('round-trips canonical enemy groups, original biomes and scenes at nonzero page offsets', () => {
  for (const values of [Array.from({ length: 300 }, (_, i) => entry(i + 1024)),
    Array.from({ length: 300 }, (_, i) => scene(i + 1024))]) {
    const before = structuredClone(values);
    const page = packGenerationPage(values, world, 1024);
    if (Array.isArray(page)) throw Error('Expected a packed page');
    expect(page.other).toHaveLength(0);
    const read = unpackGenerationPage(structuredClone(page), world, 1024, values.length);
    expect(read).toStrictEqual(before);
    expect(JSON.stringify(read)).toBe(JSON.stringify(before));
    expect(values).toStrictEqual(before);
  }
});

it('keeps custom fields, explicit IDs, horde members, undefined, nonfinite numbers and binary data intact', () => {
  const values: unknown[] = snapshot(100).poisByPW[world];
  values[0] = { ...entry(0), id: 'custom' };
  values[1] = { ...entry(1), items: [entry(1).items[0], entry(2).items[0]] };
  values[2] = { ...entry(2), items: [{ ...entry(2).items[0], extra: true }] };
  values[3] = { ...entry(3), extra: [NaN, undefined, Infinity, new Uint8Array([1,2])] };
  values[4] = { ...entry(4), items: Object.assign(entry(4).items, { flags: [1] }) };
  values[5] = { ...scene(0), imgData: new ArrayBuffer(2) };
  values[6] = undefined;
  values[7] = null;
  values[8] = { ...scene(1), newField: 'preserve' };
  const page = packGenerationPage(values, world, 0);
  if (Array.isArray(page)) throw Error('Expected a packed page');
  expect(page.other).toHaveLength(9);
  expect(unpackGenerationPage(structuredClone(page), world, 0, values.length)).toStrictEqual(structuredClone(values));
});

it('uses native records if a reference would cross the split between packed and other objects', () => {
  const values = snapshot(100).poisByPW[world];
  for (const ref of [values[1], values[1].items, values[1].items[0]]) {
    const input = [...values, { other: { ref } }];
    expect(packGenerationPage(input, world, 0)).toBe(input);
  }
});

it('rejects incomplete, misplaced or malformed payloads and accepts earlier uncompressed pages', () => {
  const values = snapshot(100).poisByPW[world];
  expect(unpackGenerationPage(values, world, 0, 100)).toBe(values);
  const page = packGenerationPage(values, world, 0);
  if (Array.isArray(page)) throw Error('Expected a packed page');
  for (const p of [{ ...page, world: '0,0' }, { ...page, offset: 1024 }, { ...page, format: 'older' },
    { ...page, data: page.data.slice(0, -1) }, { ...page, other: [null] }, { ...page, strings: [] }]) {
    expect(unpackGenerationPage(p as typeof page, world, 0, 100)).toBeUndefined();
  }
  for (const tag of [0, NaN, -10000, 0.5, 1e15]) {
    const p = structuredClone(page); p.data[0] = tag;
    expect(unpackGenerationPage(p, world, 0, 100)).toBeUndefined();
  }
});

it('restores mixed pages atomically and retains the prior generation after failed replacement', async () => {
  const fixture = generationCacheDB(), owner = new OptionalCacheDatabase('packed-pages', 14, () => {});
  const original = snapshot(2050); // two packed pages and a short raw page per section
  await writeGenerationCache(owner, fixture.db, 'generations', original);
  const pages = Array.from(fixture.records.values()).filter(p => p.values);
  expect(pages.filter(p => Array.isArray(p.values))).toHaveLength(2);
  expect(pages.filter(p => !Array.isArray(p.values))).toHaveLength(4);
  fixture.failAfterPuts(2);
  await expect(writeGenerationCache(owner, fixture.db, 'generations', snapshot(4000))).rejects.toMatchObject({ name: 'DataCloneError' });
  expect(await readGenerationCache(owner, fixture.db, 'generations', original.cacheKey)).toStrictEqual(original);
  pages[1].values.strings.length = 0;
  expect(await readGenerationCache(owner, fixture.db, 'generations', original.cacheKey)).toBeUndefined();
});
