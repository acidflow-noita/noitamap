import { afterEach, expect, it, vi } from 'vitest';
import { OptionalCacheDatabase } from '../src/telescope/cache-storage';
import { expireGenerationCache, generationCacheRecords, readGenerationCache, writeGenerationCache } from '../src/telescope/generation-cache-records';
import { generationCacheDB } from './helpers/generation-cache-db';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const original = 'generation-pages-v1', compact = 'generation-pages-v2';
const cacheKey = '42-live', store = 'generations';
const owner = () => new OptionalCacheDatabase('layer-run-tests', 14, () => {});
const manifest = (db: ReturnType<typeof generationCacheDB>) => db.records.get(JSON.stringify([original, cacheKey, -1]));
function layer(width: number, mapH: number) {
  const rgb = new Uint8Array(width * (mapH + 4) * 3);
  for (let i = 0; i < rgb.length; i += 3) {
    const run = Math.floor(i / 903);
    if (run % 3 === 0) continue;
    if (run % 3 === 1) rgb.fill(255, i, i + 3);
    else { rgb[i] = run; rgb[i + 1] = run >> 8; rgb[i + 2] = 0x42; }
  }
  return { width, mapH, buffer: rgb.buffer, validChunks: ['1,0', '3,2'] };
}

function generation(pages = 5, timestamp = 12) {
  return { cacheKey, timestamp, biomeDataPixels: new Uint8Array([4, 255, 0, 42]).buffer,
    tileLayers: [{ buffer: null }, layer(513, 506), { buffer: null }, layer(517, 502), { buffer: null }],
    poisByPW: { '0,0': Array.from({ length: pages * 1024 }, (_, i) => i) },
    pixelScenesByPW: { '0,0': [] } };
}

it('retains raw RGB bytes across chunk boundaries, 256-pixel runs, fill layers and nonconsecutive Wang claims', async () => {
  const fixture = generationCacheDB(), storage = owner(), input = generation();
  const before = structuredClone(input), hint = vi.fn();
  await writeGenerationCache(storage, fixture.db, store, input);
  const header = manifest(fixture);
  expect(header.format).toBe(compact);
  expect(header.layerRuns.chunks.length).toBeGreaterThan(1);
  expect(header.value.tileLayers.every((r: any) => r.buffer === null)).toBe(true);
  expect(input).toStrictEqual(before);
  const actual = await readGenerationCache<typeof input>(storage, fixture.db, store, cacheKey, preview => {
    hint(preview.biomeDataPixels.slice(0), preview.tileLayers.length);
  });
  expect(hint).toHaveBeenCalledWith(input.biomeDataPixels, input.tileLayers.length);
  expect(actual).toStrictEqual(before);
  structuredClone(actual!.tileLayers[1].buffer, { transfer: [actual!.tileLayers[1].buffer!] });
  expect(actual!.tileLayers[3]).toStrictEqual(before.tileLayers[3]);
  expect(await readGenerationCache(storage, fixture.db, store, cacheKey)).toStrictEqual(before);
});

it('supports both directions of replacement without changing the keys that older clients delete', async () => {
  const fixture = generationCacheDB(), storage = owner(), first = generation(1, 10);
  await writeGenerationCache(storage, fixture.db, store, first);
  expect(manifest(fixture).format).toBe(original);
  expect(await readGenerationCache(storage, fixture.db, store, cacheKey)).toEqual(first);
  const next = generation();
  await writeGenerationCache(storage, fixture.db, store, next);
  // A v1 reader tests this literal before returning any header data. There
  // must not be a second legacy key containing a stale complete generation.
  expect(manifest(fixture).format).toBe(compact);
  expect(fixture.records.has(cacheKey)).toBe(false);
  expect([...fixture.records.values()].every(record => record.cacheKey[0] === original)).toBe(true);
  expect(await readGenerationCache(storage, fixture.db, store, cacheKey)).toEqual(next);
  const olderWriter = generation(1, 13);
  await writeGenerationCache(storage, fixture.db, store, olderWriter);
  expect(manifest(fixture).format).toBe(original);
  expect(fixture.records.size).toBe(2);
  expect(await readGenerationCache(storage, fixture.db, store, cacheKey)).toEqual(olderWriter);
  await writeGenerationCache(storage, fixture.db, store, next);
  await expireGenerationCache(storage, fixture.db, store, cacheKey, 13);
  expect(fixture.records.size).toBe(0);
});

it.each([[1, 5], [5, 1], [5, 5]])('rolls back a quota failure replacing a %i-page record with %i pages', async (from, to) => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fixture = generationCacheDB(), storage = owner(), initial = generation(from);
  await writeGenerationCache(storage, fixture.db, store, initial);
  fixture.failAfterPuts(to + 1, true); // reject the header after all its new pages
  await expect(writeGenerationCache(storage, fixture.db, store, generation(to, 15))).rejects.toMatchObject({
    cause: { name: 'QuotaExceededError' },
  });
  expect(await readGenerationCache(storage, fixture.db, store, cacheKey)).toEqual(initial);
});

it.each(['missing', 'empty', 'length', 'oversize', 'altered', 'surplus', 'truncated', 'reordered', 'timestamp', 'version'])(
  'never publishes a generation with %s terrain data', async damage => {
    const fixture = generationCacheDB(), storage = owner();
    await writeGenerationCache(storage, fixture.db, store, generation());
    const header = manifest(fixture), { lengths, chunks } = header.layerRuns;
    if (damage === 'missing') delete header.layerRuns;
    if (damage === 'empty') chunks[1] = new Uint32Array();
    if (damage === 'length') lengths[1]--;
    if (damage === 'oversize') lengths[1] = 0x7fffffff;
    if (damage === 'altered') chunks[0][0] ^= 0x10;
    if (damage === 'surplus') chunks[0] = Uint32Array.from([...chunks[0], 0]);
    if (damage === 'truncated') chunks[1] = chunks[1].slice(0, -1);
    if (damage === 'reordered') chunks.reverse();
    if (damage === 'timestamp') header.value.timestamp++;
    if (damage === 'version') header.format = original;
    expect(await readGenerationCache(storage, fixture.db, store, cacheKey)).toBeUndefined();
  });

it('charges restored buffers to idle memory and validates the atomic witness before handing them over', async () => {
  const fixture = generationCacheDB(), storage = owner(), input = generation();
  const nonce = '12345678-1234-4234-9234-123456789abc';
  await writeGenerationCache(storage, fixture.db, store, input, 0, nonce);
  const verify = vi.fn(), sizes: number[] = [];
  const ahead = { accepts: () => true, verified: verify, fits(value: unknown) {
    if (value instanceof ArrayBuffer) sizes.push(value.byteLength);
    return true;
  } };
  expect(await readGenerationCache(storage, fixture.db, store, cacheKey, undefined, ahead)).toEqual(input);
  expect(sizes).toEqual(input.tileLayers.flatMap(l => l.buffer ? [l.buffer.byteLength] : []));
  expect(verify).toHaveBeenCalledWith({ nonce, pages: 5 });
  verify.mockClear();
  expect(await readGenerationCache(storage, fixture.db, store, cacheKey, undefined,
    { ...ahead, fits: value => !(value instanceof ArrayBuffer) })).toBeUndefined();
  expect(verify).not.toHaveBeenCalled();
});

it.each(['small', 'noise', 'unsupported', 'shared', 'baked'])('leaves %s terrain on the v1 path', kind => {
  const input = generation();
  if (kind === 'small') input.tileLayers = [layer(8, 8)];
  if (kind === 'unsupported') input.tileLayers[1].buffer = new ArrayBuffer(23);
  if (kind === 'shared') input.tileLayers[3] = input.tileLayers[1];
  if (kind === 'baked') Object.assign(input, { bakedPublication: 'daily' });
  if (kind === 'noise') for (const l of input.tileLayers) if (l.buffer) {
    const bytes = new Uint8Array(l.buffer);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i;
  }
  const header = [...generationCacheRecords(input)].at(-1)!;
  expect(header).toMatchObject({ format: original, value: { tileLayers: input.tileLayers } });
});

it('overlaps up to 16 small reads for a desktop restore while retaining page validation', async () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
  vi.stubGlobal('navigator', { hardwareConcurrency: 8, maxTouchPoints: 0 });
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('Worker', class {});
  const fixture = generationCacheDB(), storage = owner(), input = generation(65);
  await writeGenerationCache(storage, fixture.db, store, input);
  const reads = vi.spyOn(storage, 'read');
  const restored = await readGenerationCache<typeof input>(storage, fixture.db, store, cacheKey, () => {
    expect(reads).toHaveBeenCalledTimes(17);
  });
  expect(reads).toHaveBeenCalledTimes(18);
  expect(restored).toEqual(input);
  for (const [key, record] of fixture.records) if (record.cacheKey[2] === 64) fixture.records.delete(key);
  expect(await readGenerationCache(storage, fixture.db, store, cacheKey, () => {})).toBeUndefined();
});

it('queues compact snapshot ranges before synchronous preview work without growing individual batches', async () => {
  const fixture = generationCacheDB(), storage = owner(), input = generation(34);
  await writeGenerationCache(storage, fixture.db, store, input);
  const reads = vi.spyOn(storage, 'read');
  const restored = await readGenerationCache<typeof input>(storage, fixture.db, store, cacheKey, (header, groups) => {
    expect(groups).toEqual([['0,0', 34 * 1024]]);
    expect(header.poisByPW['0,0']).toEqual([]);
    expect(reads).toHaveBeenCalledTimes(9); // Header and up to eight pending ranges
  });
  expect(reads).toHaveBeenCalledTimes(10); // Nine ranges, four pages each at most
  expect(restored).toEqual(input);
});
