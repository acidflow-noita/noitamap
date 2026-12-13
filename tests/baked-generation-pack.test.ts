import { afterEach, describe, expect, it, vi } from 'vitest';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packGeneration, writeGenerationPack } from '../build_scripts/baked-generation-pack.mjs';
import { generationPackFile, readGenerationPack, unpackGeneration, validGenerationPack } from '../src/telescope/baked-generation-pack';
import { probeBakedDZIs } from '../src/telescope/baked-dzi-loader';
import { bakedImages } from '../src/telescope/baked-tile-cache';
import { fetchBakedGeneration } from '../src/telescope/baked-generation';

const seed = 1902800371, renderId = 'regular-2026', generatedAt = '2026-12-13T00:11:06.040Z';
const child = (x: number, y: number) => ({ type: 'entity', entity: 'fungus', x, y });
const group = (x: number, y: number) => ({ type: 'enemies', items: [
  child(x + 1.7938485145568848, y + 1.7938485145568848), child(x - 2.25, y), child(x + 5, y + 5),
], x, y, biome: 'rainforest_open' });
const item = { type: 'item', x: 90, y: 85, item: 'potion', material: 'water' };
function file(pw = 0) {
  return {
    version: 1, seed, renderId, generatedAt, gameMode: 'normal', ngPlus: 0, isNGP: false, startingLoadoutVersion: 1,
    worldSize: 1, worldCenter: 0, parallelWorlds: [pw], biomeDataPixels: 'AAAAAA==', biomeDataW: 1, biomeDataH: 1,
    poisByPW: { [pw + ',0']: [item, group(-105, 15), { ...group(1015, 7487), originalBiome: 'rainforest',
      originalX: 1015, originalY: 7487 }, { ...group(11, -7), id: 'keep', items: [{ ...child(2, 3), custom: true }] },
      { ...group(20, -4), originalBiome: 'other', originalX: 19, originalY: -3 },
      { type: 'chest', x: 20, y: 925, items: [item] }, group(35, -7), group(1.75, 2.75)] },
    pixelScenesByPW: { [pw + ',0']: [1, 2, 1, -3].map(i => ({
      x: 230 + 25 * i, y: 132 + 3 * i, width: 20, height: 30, name: 'potion_altar',
      key: 'general/potion_altar', variantKey: 'biome=general', imgData: null,
    })) },
  };
}
const blob = (bytes: Uint8Array) => new Blob([Uint8Array.from(bytes)]);
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('compact Daily metadata', () => {
  it.each([true, false])('stops all three transfers when another seed takes over (compact=%s)', async compact => {
    const { info } = packGeneration(file());
    const controller = new AbortController();
    const read = vi.spyOn(bakedImages, 'get').mockResolvedValue(undefined);
    const save = vi.spyOn(bakedImages, 'put').mockResolvedValue(undefined);
    const signals: AbortSignal[] = [], paths: string[] = [];
    let allStarted!: () => void;
    const started = new Promise<void>(resolve => { allStarted = resolve; });
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const signal = init.signal!;
      paths.push(new URL(url).pathname);
      signals.push(signal);
      if (signals.length === 3) allStarted();
      return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    });
    const pending = fetchBakedGeneration('daily', ['left', 'middle', 'right'], seed, renderId, {
      signal: controller.signal,
      publicationTimes: { left: generatedAt, middle: generatedAt, right: generatedAt },
      packs: compact ? { left: info, middle: info, right: info } : undefined,
    });
    await started;
    controller.abort();
    expect(await pending).toBeNull();
    expect(paths).toEqual(Array(3).fill(compact ? '/' + generationPackFile : '/generation.json'));
    expect(signals.every(s => s.aborted)).toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
    expect(save).not.toHaveBeenCalled();
  });

  it('retries a truncated packed transfer without downloading the full JSON', async () => {
    const input = file(), { info, bytes } = packGeneration(input);
    vi.spyOn(bakedImages, 'get').mockResolvedValue(undefined);
    const save = vi.spyOn(bakedImages, 'put').mockResolvedValue(undefined);
    const lookup = vi.fn(async (_url: string) => new Response(blob(bytes))).mockResolvedValueOnce(
      new Response(new ReadableStream({ start(c) { c.error(new DOMException('Partial response', 'AbortError')); } })));
    vi.stubGlobal('fetch', lookup);
    const result = await fetchBakedGeneration('daily', ['middle'], seed, renderId,
      { publicationTimes: { middle: generatedAt }, packs: { middle: info } });
    expect(lookup.mock.calls.map(([url]) => new URL(url).pathname)).toEqual(Array(2).fill('/' + generationPackFile));
    expect(result?.poisByPW).toEqual(input.poisByPW);
    expect(save).toHaveBeenCalledOnce();
  });

  it('rejects stale cached and downloaded report metadata outside the tile probe', async () => {
    const renderId = 'regular-674809122-full-pixel-v21-instant-gold-cavern-0249e25379e68edc-cpu';
    const old = { ...file(), seed: 674809122, renderId };
    vi.spyOn(bakedImages, 'get').mockResolvedValue({ blob: new Blob([JSON.stringify(old)]) } as any);
    const lookup = vi.fn(async () => new Response(JSON.stringify(old)));
    vi.stubGlobal('fetch', lookup);
    expect(await fetchBakedGeneration('previous-daily', ['middle'], old.seed)).toBeNull();
    expect(lookup).toHaveBeenCalledOnce();
  });

  it('reconstructs every field in order, including independent children and fractional or asymmetric offsets', async () => {
    const input = { ...file(), extra: { name: 'íce', id: 0 } };
    const { info, bytes } = packGeneration(input);
    const encoded = JSON.parse(gunzipSync(bytes).toString());
    expect(encoded.poisByPW['0,0'].x).toEqual([-105, 1120, -980]);
    expect(encoded.poisByPW['0,0'].templates).toHaveLength(2);
    expect(encoded.pixelScenesByPW['0,0'].templates).toHaveLength(1);
    const result = await readGenerationPack(blob(bytes), info);
    expect(JSON.stringify(result)).toBe(JSON.stringify(input));
    const rows = result.poisByPW['0,0'];
    rows[1].items[0].entity = 'changed';
    expect(rows[6].items[0].entity).toBe('fungus');
    expect(packGeneration(input).info).toEqual(info);
  });

  it('writes the verified sibling that a publication manifest points to', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'generation-pack-'));
    try {
      const metadata = file(-1), info = await writeGenerationPack(dir, metadata);
      const packed = blob(await readFile(join(dir, generationPackFile)));
      expect(await readGenerationPack(packed, info!)).toEqual(metadata);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it('rejects a damaged digest, length, unsupported version and out-of-range positions', async () => {
    const { info, bytes } = packGeneration(file());
    for (const patch of [{ bytes: info.bytes + 1 }, { unpacked: info.unpacked + 1 }, { unpacked: 10 },
      { sha256: 'a'.repeat(64) }, { version: 99 }, { bytes: 0 }, { unpacked: 2 ** 32 }])
      await expect(readGenerationPack(blob(bytes), { ...info, ...patch } as any)).rejects.toThrow();
    expect(validGenerationPack({ ...info, sha256: '../bad' } as any)).toBe(false);
    const parsed = () => JSON.parse(gunzipSync(bytes).toString());
    for (const change of [(p: any) => { p.x.length = 0; }, (p: any) => { p.slots[1] = 1000; },
      (p: any) => { p.offsets.pop(); }, (p: any) => { p.offsets.push(3); }, (p: any) => { p.offsets[1] = []; },
      (p: any) => { p.templates[0] = null; }]) {
      const record = parsed();
      change(record.poisByPW['0,0']);
      expect(() => unpackGeneration(record)).toThrow();
    }
  });

  it('accepts mixed publications and ignores invalid per-world advertisements', async () => {
    const { info } = packGeneration(file());
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const world = new URL(url).hostname.split('.')[0].slice(6);
      const pw = ['left', 'middle', 'right'].indexOf(world) - 1;
      return Response.json({ seed, world, complete: true, renderId, generatedAt,
        ...(pw !== 1 && { generationPack: pw === 0 ? info : { ...info, version: 999 } }),
        regions: [{ pw, dzi: 'map.dzi', minX: 0, minY: 0, fullW: 35840, fullH: 73728 }] });
    }));
    expect(await probeBakedDZIs('daily', seed, undefined, undefined, false))
      .toMatchObject({ baked: true, generationPacks: { middle: info } });
  });

  it.each(['valid', 'old cache', 'blocked', 'damaged', 'missing', 'stale time', 'stale seed', 'wrong world', 'unsupported'])
    ('uses only verified metadata and recovers from %s', async mode => {
      const good = file();
      const { info, bytes } = packGeneration(mode === 'stale time' ? { ...good, generatedAt: 'yesterday' }
        : mode === 'stale seed' ? { ...good, seed: 8 } : mode === 'wrong world' ? file(-1) : good);
      const cache = new Map<string, Blob>();
      if (mode === 'old cache') cache.set('packed-generation/regular:' + seed + '/middle', new Blob(['old']));
      vi.spyOn(bakedImages, 'get').mockImplementation(async key => {
        const saved = cache.get(key);
        return saved ? { key, blob: saved, saved: Date.now(), meta: null } : undefined;
      });
      vi.spyOn(bakedImages, 'put').mockImplementation(async (key, value) => { cache.set(key, value); });
      if (mode === 'unsupported') vi.stubGlobal('DecompressionStream', undefined);
      const requests: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        requests.push(new URL(url).pathname);
        expect(init.priority).toBe('high');
        if (url.includes('generation.json')) return Response.json(good);
        expect(url).toBe('https://daily-middle.acidflow.stream/' + generationPackFile + '?v=' + info.sha256);
        if (mode === 'blocked') throw Error('offline');
        if (mode === 'missing') return new Response(null, { status: 404 });
        if (mode === 'damaged') bytes[15] ^= 1;
        return new Response(blob(bytes));
      });
      const get = () => fetchBakedGeneration('daily', ['middle'], seed, renderId,
        { publicationTimes: { middle: generatedAt }, packs: { middle: info } });
      const result = await get();
      expect(result?.poisByPW['0,0']).toEqual(good.poisByPW['0,0']);
      expect(result?.worldPublishedAt).toEqual({ middle: generatedAt });
      if (mode === 'valid' || mode === 'old cache') {
        expect((await get())?.poisByPW).toEqual(result?.poisByPW);
        expect(requests).toEqual(['/' + generationPackFile]);
      } else expect(requests).toEqual([...(mode === 'unsupported' ? [] : ['/' + generationPackFile]), '/generation.json']);
    });
});
