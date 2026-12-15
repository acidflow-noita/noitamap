import { afterEach, expect, it, vi } from 'vitest';
import { OptionalCacheDatabase } from '../src/telescope/cache-storage';
import { PAGE_ITEMS, packGenerationPage, sharePOIPages, unpackGenerationPage } from '../src/telescope/generation-page';
import { generationCacheRecords, readGenerationCache, writeGenerationCache } from '../src/telescope/generation-cache-records';
import { readMarkerTransfer } from '../src/telescope/marker-transfer';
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
function group(i: number, count = 3) {
  const row = entry(i);
  row.items = Array.from({ length: count }, (_, j) => {
    const x = row.x + j / 7 - 0.5, y = j ? row.y + j - 0.25 : -0;
    return { type: 'entity', entity: j & 1 ? 'bat' : 'hämy', x, y,
      id: 'd-' + row.id + '_item_entity_' + Math.round(x) + '_' + Math.round(y) + '_' + j };
  });
  return row;
}
const snapshot = (count: number) => ({
  cacheKey: 'example', timestamp: 11, poisByPW: { [world]: Array.from({ length: count }, (_, i) => entry(i)) },
  pixelScenesByPW: { [world]: Array.from({ length: count }, (_, i) => scene(i)) },
});

it('encodes live placements once when marker and storage readers overtake each other', () => {
  const input = snapshot(PAGE_ITEMS + 150);
  const rows = input.poisByPW[world];
  rows[PAGE_ITEMS] = group(PAGE_ITEMS);
  rows[2].items[0].id = 'preserve-custom-id';
  const shared = sharePOIPages(input.poisByPW);
  const records = generationCacheRecords(input, shared);
  const last = shared(world, PAGE_ITEMS);
  const firstStored = records.next().value;
  const first = shared(world, 0);
  expect(firstStored.values).toBe(first);
  expect(records.next().value.values).toBe(last);
  expect(records.next().value.values).not.toBe(first); // scene page at the same offset
  if (Array.isArray(first) || Array.isArray(last)) throw Error('Expected packed pages');
  for (const [page, offset] of [[first, 0], [last, PAGE_ITEMS]] as const) {
    const expected = rows.slice(offset, offset + PAGE_ITEMS);
    const packet = structuredClone({ page, length: expected.length });
    expect(readMarkerTransfer(packet, world, offset)).toStrictEqual(expected);
    expect(unpackGenerationPage(structuredClone(page), world, offset, expected.length)).toStrictEqual(expected);
  }
  // Neither a later read nor another seed should retain the earlier page.
  expect(shared(world, 0)).not.toBe(first);
  expect(sharePOIPages(input.poisByPW)(world, PAGE_ITEMS)).not.toBe(last);
});

it('round-trips canonical enemy groups, original biomes and scenes at nonzero page offsets', () => {
  for (const values of [Array.from({ length: 300 }, (_, i) => entry(i + 1024)),
    Array.from({ length: 300 }, (_, i) => scene(i + 1024))]) {
    const before = structuredClone(values);
    const page = packGenerationPage(values, world, 1024);
    if (Array.isArray(page)) throw Error('Expected a packed page');
    expect(page.format).toBe('placements-v1');
    expect(page.other).toHaveLength(0);
    const read = unpackGenerationPage(structuredClone(page), world, 1024, values.length);
    expect(read).toStrictEqual(before);
    expect(JSON.stringify(read)).toBe(JSON.stringify(before));
    expect(values).toStrictEqual(before);
  }
});

it('packs multi-creature groups losslessly alongside older rows and preserves noncanonical groups verbatim', () => {
  const values = Array.from({ length: 120 }, (_, i) => group(1024 + i, 1 + i % 5));
  values[0] = group(1024, 32);
  values[1] = group(1025, 33);
  values[2].items[2].id = 'different';
  Object.assign(values[3].items[2], { extra: 5 });
  Object.assign(values[4].items, { active: true });
  delete values[7].items[1];
  const before = structuredClone(values);
  const page = packGenerationPage(values, world, 1024);
  if (Array.isArray(page)) throw Error('Expected a packed page');
  expect(page.format).toBe('placements-v2');
  expect(page.other).toHaveLength(5);
  const restored = unpackGenerationPage(structuredClone(page), world, 1024, values.length);
  expect(restored).toStrictEqual(before);
  expect(JSON.stringify(restored)).toBe(JSON.stringify(before));
  expect(values).toStrictEqual(before);
  const linked = [...values, { child: values[0].items[31] }];
  expect(packGenerationPage(linked, world, 1024)).toBe(linked);
});

it('rejects a truncated, mismatched or invalid multi-creature page without publishing a partial group', () => {
  const values = Array.from({ length: 100 }, (_, i) => group(i));
  const page = packGenerationPage(values, world, 0);
  if (Array.isArray(page) || !page.children) throw Error('Expected packed groups');
  const unknown = page.children.slice();
  unknown[0] = -1;
  for (const children of [undefined, page.children.slice(3), page.children.slice(0, -1),
    new Float64Array(page.children.length + 3), unknown]) {
    expect(unpackGenerationPage({ ...page, children }, world, 0, values.length)).toBeUndefined();
  }
  expect(unpackGenerationPage({ ...page, format: 'placements-v1' }, world, 0, values.length)).toBeUndefined();
  for (const [index, bad] of [[3, 1], [4, 0], [4, 2.5], [4, 33], [4, NaN]]) {
    const data = page.data.slice();
    data[index] = bad;
    expect(unpackGenerationPage({ ...page, data }, world, 0, values.length)).toBeUndefined();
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

it('restores exact canonical IDs across signs, decimal boundaries, groups and fallback pages', () => {
  const xValues = [0, -0, -0.5, 0.5, 9.49, 9.5, -99.5, -99.51, 100.5, 999.5, 10000, 99999.51, -1000000, 9999999, -9999999];
  for (const [worldKey, offset, special] of [
    [world, 9998976, -9999999],
    [world, 0, NaN],
    [world, 0, Infinity],
    [world, 0, 1e30],
    [world, 10000000, 0],
    ['wörld,🌠\n', 0, 0],
  ] as const) {
    const values = Array.from({ length: 1024 }, (_, i) => {
      const x = xValues[i % xValues.length], y = xValues[(i + 1) % xValues.length];
      const id = 'd-pw_' + worldKey.replaceAll(',', '_') + '_enemies_' + Math.round(x) + '_' + Math.round(y) + '_' + (i + offset);
      const items = Array.from({ length: i % 64 === 0 ? 32 : 1 }, (_, j) => {
        const cx = i === 1023 ? special : xValues[(i + j + 2) % xValues.length], cy = -x;
        return { type: 'entity', entity: 'bat', x: cx, y: cy,
          id: 'd-' + id + '_item_entity_' + Math.round(cx) + '_' + Math.round(cy) + '_' + j };
      });
      return { type: 'enemies', items, x, y, biome: 'coalmine', id };
    });
    const page = packGenerationPage(values, worldKey, offset);
    if (Array.isArray(page)) throw Error('Expected a packed page');
    expect(unpackGenerationPage(structuredClone(page), worldKey, offset, values.length)).toStrictEqual(values);
  }
});
