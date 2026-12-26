import { afterEach, expect, it, vi } from 'vitest';
import { OptionalCacheDatabase } from '../src/telescope/cache-storage';
import { expireGenerationCache, generationCacheRecords, generationMissing, readGenerationCache, writeGenerationCache } from '../src/telescope/generation-cache-records';
import { generationCacheDB } from './helpers/generation-cache-db';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const owner = () => new OptionalCacheDatabase('test-generation-pages', 14, () => {});
function entry(length: number, cacheKey = '42-all') {
  return { cacheKey, timestamp: Date.now(), seed: 42,
    tileLayers: [{ buffer: Uint8Array.from([0, 255, 1]).buffer, validChunks: ['1,0', '-2,3'] }],
    sage: { previous: 41 }, reportInventory: { worlds: { 0: { count: 3 } } },
    poisByPW: { '0,0': Array.from({ length }, (_, i) => ({ type: 'chest', x: i, value: NaN, missing: undefined,
      items: [{ type: 'wand', x: i + 0.5, cards: ['BOMB'] }] })), '-1,-1': [] },
    pixelScenesByPW: { '0,0': [{ x: 5, y: -25929, width: 512, height: 1139, name: 'watercave', imgData: null }] },
  };
}

it('reuses a complete baked publication and replaces it on a rebake or expiry', async () => {
  const fixture = generationCacheDB(), storage = owner();
  const original = { ...entry(2049), bakedPublication: 'first' };
  await writeGenerationCache(storage, fixture.db, 'generations', original);
  fixture.failAfterPuts(1);
  await writeGenerationCache(storage, fixture.db, 'generations', { ...original, timestamp: original.timestamp + 1 });
  expect(await readGenerationCache(storage, fixture.db, 'generations', original.cacheKey)).toEqual(original);
  fixture.allowPuts();
  const republished = { ...entry(9), bakedPublication: 'second' };
  await writeGenerationCache(storage, fixture.db, 'generations', republished);
  expect(await readGenerationCache(storage, fixture.db, 'generations', original.cacheKey)).toEqual(republished);
  const renewed = { ...republished, timestamp: republished.timestamp + 2 };
  await writeGenerationCache(storage, fixture.db, 'generations', renewed, republished.timestamp + 1);
  expect(await readGenerationCache(storage, fixture.db, 'generations', original.cacheKey)).toEqual(renewed);
});

it.each([0, 1, 1023, 1024, 1025, 4097])('round-trips %i POIs, metadata, undefined/NaN and native buffer bytes without changing input', async length => {
  const fixture = generationCacheDB(), storage = owner(), value = entry(length), before = structuredClone(value);
  await writeGenerationCache(storage, fixture.db, 'generations', value);
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey)).toEqual(value);
  expect(value).toEqual(before);
  const pages = [...fixture.records.values()].filter(record => record.values);
  expect(pages.every(page => page.values.length <= 1024)).toBe(true);
});

it('exposes a read hint before the pages are filled but never accepts a truncated generation', async () => {
  const fixture = generationCacheDB(), storage = owner(), value = entry(1025);
  const hint = vi.fn((header: typeof value) => header.poisByPW['0,0'].length);
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey, hint)).toBeUndefined();
  expect(hint).not.toHaveBeenCalled();
  await writeGenerationCache(storage, fixture.db, 'generations', value);
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey, hint)).toEqual(value);
  expect(hint).toHaveReturnedWith(0);
  for (const [key, record] of fixture.records) if (record.cacheKey[2] === 1) fixture.records.delete(key);
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey, hint)).toBeUndefined();
  expect(hint).toHaveBeenCalledTimes(2);
});

it('previews validated group counts in result order, including empty worlds, before reading any pages', async () => {
  const fixture = generationCacheDB(), storage = owner(), value = entry(1025);
  await writeGenerationCache(storage, fixture.db, 'generations', value);
  const header = [...fixture.records.values()].find(record => record.format)!;
  header.arrays.unshift(header.arrays.splice(1, 1)[0]); // move only the empty world, leaving page numbers intact
  const reads = vi.spyOn(storage, 'read');
  const hint = vi.fn((_header, groups) => {
    expect(reads).toHaveBeenCalledTimes(1);
    expect(groups).toEqual([['0,0', 1025], ['-1,-1', 0]]);
  });
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey, hint)).toEqual(value);
  expect(hint).toHaveBeenCalledOnce();
});

it('reads an untouched legacy generation and replaces it atomically with pages', async () => {
  const fixture = generationCacheDB(), storage = owner(), original = entry(4);
  fixture.records.set(original.cacheKey, structuredClone(original));
  expect(await readGenerationCache(storage, fixture.db, 'generations', original.cacheKey)).toEqual(original);
  const replacement = entry(1000);
  const writing = writeGenerationCache(storage, fixture.db, 'generations', replacement);
  expect(fixture.records.get(original.cacheKey)).toEqual(original);
  await writing;
  expect(fixture.records.has(original.cacheKey)).toBe(false);
  expect(await readGenerationCache(storage, fixture.db, 'generations', original.cacheKey)).toEqual(replacement);
});

it('restores four small world pages with one bulk read', async () => {
  const fixture = generationCacheDB(), storage = owner(), value = entry(1);
  const snapshot = { ...value, poisByPW: { ...value.poisByPW, '-1,-1': value.poisByPW['0,0'] },
    pixelScenesByPW: { ...value.pixelScenesByPW, '1,1': value.pixelScenesByPW['0,0'] } };
  await writeGenerationCache(storage, fixture.db, 'generations', snapshot);
  const reads = vi.spyOn(storage, 'read');
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey)).toEqual(snapshot);
  expect(reads).toHaveBeenCalledTimes(2); // one header and one range covering both sections
});

it('overlaps a bounded number of foreground reads while keeping idle reads cancellable page by page', async () => {
  const fixture = generationCacheDB(), storage = owner();
  const value = { ...entry(0), poisByPW: { '0,0': Array.from({ length: 20 * 1024 + 1 }, (_, i) => i) } };
  const nonce = '12345678-1234-4234-9234-123456789abc';
  const read = storage.read.bind(storage);
  let pending = 0, peak = 0;
  vi.spyOn(storage, 'read').mockImplementation((request, wait) => {
    peak = Math.max(peak, ++pending);
    return read(request, wait).finally(() => { pending--; });
  });
  await writeGenerationCache(storage, fixture.db, 'generations', value, 0, nonce);
  expect(peak).toBe(2);
  peak = 0;
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey)).toEqual(value);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(4);
  peak = 0;
  const ahead = { accepts: () => true, fits: () => true, verified: vi.fn() };
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey, undefined, ahead)).toEqual(value);
  expect(peak).toBe(1);
  expect(ahead.verified).toHaveBeenCalledWith({ nonce, pages: 22 });
  const last = [...fixture.records.entries()].find(([, record]) => record.cacheKey[2] === 20)!;
  fixture.records.delete(last[0]);
  expect(await readGenerationCache(storage, fixture.db, 'generations', value.cacheKey)).toBeUndefined();
});

it('rolls back failed replacement pages and retains the previous complete generation', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fixture = generationCacheDB(), storage = owner(), original = entry(1000);
  await writeGenerationCache(storage, fixture.db, 'generations', original);
  const before = structuredClone(fixture.records);
  fixture.failAfterPuts(3);
  await expect(writeGenerationCache(storage, fixture.db, 'generations', entry(2000))).rejects.toMatchObject({ name: 'DataCloneError' });
  expect(fixture.records).toEqual(before);
  fixture.allowPuts();
  expect(await readGenerationCache(owner(), fixture.db, 'generations', original.cacheKey)).toEqual(original);
});

it.each(['missing', 'short', 'timestamp'])('treats a %s page as a miss instead of publishing partial POIs', async damage => {
  const fixture = generationCacheDB(), storage = owner(), original = entry(2700);
  await writeGenerationCache(storage, fixture.db, 'generations', original);
  const [key, page] = [...fixture.records.entries()].find(([, record]) => record.cacheKey[2] === 1)!;
  if (damage === 'missing') fixture.records.delete(key);
  else if (damage === 'short') page.values.pop();
  else page.timestamp--;
  expect(await readGenerationCache(storage, fixture.db, 'generations', original.cacheKey)).toBeUndefined();
});

it('removes replaced surplus pages without touching another seed', async () => {
  const fixture = generationCacheDB(), storage = owner(), other = entry(800, '43-all');
  await writeGenerationCache(storage, fixture.db, 'generations', entry(4100));
  await writeGenerationCache(storage, fixture.db, 'generations', other);
  const small = entry(1);
  await writeGenerationCache(storage, fixture.db, 'generations', small);
  expect(fixture.records.size).toBe([...generationCacheRecords(small), ...generationCacheRecords(other)].length);
  expect(await readGenerationCache(storage, fixture.db, 'generations', '43-all')).toEqual(other);
});

it('uses the stored page size so future batch tuning does not invalidate existing records', async () => {
  const fixture = generationCacheDB(), storage = owner(), original = entry(5);
  const records = [...generationCacheRecords(original)];
  const header = structuredClone(records.at(-1)!) as any;
  header.pageItems = 2;
  const values = original.poisByPW['0,0'];
  for (const [index, page] of [values.slice(0, 2), values.slice(2, 4), values.slice(4), original.pixelScenesByPW['0,0']].entries()) {
    const cacheKey = ['generation-pages-v1', original.cacheKey, index];
    fixture.records.set(JSON.stringify(cacheKey), { cacheKey, timestamp: original.timestamp, values: structuredClone(page) });
  }
  fixture.records.set(JSON.stringify(header.cacheKey), header);
  expect(await readGenerationCache(storage, fixture.db, 'generations', original.cacheKey)).toEqual(original);
});

it.each(['version', 'size', 'missing world', 'duplicate', 'length', 'empty'])('rejects a malformed %s manifest before previewing', async damage => {
  const fixture = generationCacheDB(), storage = owner(), original = entry(100);
  await writeGenerationCache(storage, fixture.db, 'generations', original);
  const header = [...fixture.records.values()].find(record => record.format)!;
  if (damage === 'version') header.format = 'unsupported';
  else if (damage === 'size') header.pageItems = 0;
  else if (damage === 'duplicate') header.arrays.push(header.arrays[0]);
  else if (damage === 'length') header.arrays[0].length = 2 ** 32;
  else if (damage === 'empty') header.arrays[0] = null;
  else header.arrays.pop();
  const hint = vi.fn();
  expect(await readGenerationCache(storage, fixture.db, 'generations', original.cacheKey, hint)).toBeUndefined();
  expect(hint).not.toHaveBeenCalled();
});

it('expires only the requested seed, including its header, pages and legacy record', async () => {
  const fixture = generationCacheDB(), storage = owner(), old = { ...entry(2100), timestamp: 10 };
  const other = { ...entry(1400, 'other-seed'), timestamp: 10 };
  await writeGenerationCache(storage, fixture.db, 'generations', old);
  await writeGenerationCache(storage, fixture.db, 'generations', other);
  fixture.records.set(old.cacheKey, structuredClone(old));
  const untouched = [...fixture.records].filter(([, r]) => r.cacheKey[1] === other.cacheKey);
  await expireGenerationCache(storage, fixture.db, 'generations', old.cacheKey, 20);
  expect(await readGenerationCache(storage, fixture.db, 'generations', old.cacheKey)).toBeUndefined();
  expect([...fixture.records]).toEqual(untouched);
  expect(await readGenerationCache(storage, fixture.db, 'generations', other.cacheKey)).toEqual(other);
});

it('does not expire a generation refreshed after an earlier stale read', async () => {
  const fixture = generationCacheDB(), storage = owner(), fresh = { ...entry(2100), timestamp: 30 };
  await writeGenerationCache(storage, fixture.db, 'generations', fresh);
  await expireGenerationCache(storage, fixture.db, 'generations', fresh.cacheKey, 20);
  expect(await readGenerationCache(storage, fixture.db, 'generations', fresh.cacheKey)).toEqual(fresh);
});

it.each(['legacy', 'pages'])('keeps newer %s records when expiring the other format', async newer => {
  const fixture = generationCacheDB(), storage = owner();
  const paged = { ...entry(2100), timestamp: newer === 'pages' ? 30 : 10 };
  const legacy = { ...entry(10), timestamp: newer === 'legacy' ? 30 : 10 };
  await writeGenerationCache(storage, fixture.db, 'generations', paged);
  fixture.records.set(legacy.cacheKey, structuredClone(legacy));
  await expireGenerationCache(storage, fixture.db, 'generations', legacy.cacheKey, 20);
  expect(await readGenerationCache(storage, fixture.db, 'generations', legacy.cacheKey))
    .toEqual(newer === 'legacy' ? legacy : paged);
});

it('never materializes unrelated legacy payloads while expiring a missing seed', async () => {
  const fixture = generationCacheDB(), storage = owner();
  const unrelated = { cacheKey: 'large-old-seed', timestamp: 1,
    get poisByPW() { throw new Error('Must not read the unrelated payload'); } };
  fixture.records.set(unrelated.cacheKey, unrelated);
  await expireGenerationCache(storage, fixture.db, 'generations', 'missing', 20);
  expect(fixture.records.get(unrelated.cacheKey)).toBe(unrelated);
});

it.each([
  [undefined, undefined, true], [undefined, '42-all', false], [['generation-pages-v1', '42-all', -1], undefined, false],
])('checks both header and legacy keys without reading their values (%j, %j)', async (header, legacy, missing) => {
  const storage = owner();
  const getKey = vi.fn().mockReturnValueOnce({}).mockReturnValueOnce({});
  const read = vi.spyOn(storage, 'read').mockResolvedValueOnce(header).mockResolvedValueOnce(legacy);
  const result = generationMissing(storage, { getKey } as unknown as IDBObjectStore, '42-all');
  expect(getKey.mock.calls).toEqual([[['generation-pages-v1', '42-all', -1]], ['42-all']]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(await result).toBe(missing);
});
