// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bakedTileReader, downloadBakedIndex } from '../src/telescope/baked-tile-cache';
import { bakedTileLayout, tileDigest, overviewHashCount } from '../src/telescope/baked-tile-index';
import { gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeTileDigests } from '../build_scripts/baked-tile-index.mjs';

const images = vi.hoisted(() => new Map<string, { blob: Blob }>());
vi.mock('../src/telescope/map-image-cache', () => ({
  MapImageCache: class {
    async get(key: string) { return images.get(key); }
    async put(key: string, blob: Blob) { images.set(key, { blob }); }
  },
}));
const signal = new AbortController().signal;
const pixel = (color: number) => Buffer.from([82, 73, 70, 70, 8, 0, 0, 0, 87, 69, 66, 80, color]);
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest();
const old = pixel(1), fresh = pixel(2);
const url = (host: string) => 'https://' + host + '/map_files/0/0_0.webp?v=publication';
beforeEach(() => images.clear());
afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const extent = { width: 35840, height: 73728, tileSize: 512 };
  const { count, levels } = bakedTileLayout(extent.width, extent.height, extent.tileSize);
  const bytes = Buffer.alloc(count * 32).fill(hash(old));
  const prefix = bytes.subarray(0, 32 * overviewHashCount);
  const overview = { data: prefix.toString('base64'), sha256: hash(prefix).toString('hex') };
  const sha256 = hash(bytes).toString('hex');
  const index = { ...extent, overview, sha256, url: '/tile-hashes-' + sha256 + '.bin', gzip: true as const };
  return { count, levels, index, bytes };
}

it('keeps both index forms and every overview digest tied to the same published tiles', async () => {
  const path = await mkdtemp(join(tmpdir(), 'tile-digests-'));
  try {
    const { bytes, levels, index } = fixture();
    const meta = await writeTileDigests(path, bytes, 'date');
    expect(meta).toMatchObject({ version: 1, generatedAt: 'date', tileSize: index.tileSize, sha256: index.sha256,
      gzip: true, overview: index.overview });
    expect(bytes.equals(await readFile(join(path, index.url)))).toBe(true);
    expect(gzipSync(bytes, { level: 9 }).equals(await readFile(join(path, index.url + '.gz')))).toBe(true);
    const subset = Buffer.from(meta.overview!.data, 'base64');
    expect(tileDigest(subset, levels, 13, 4, 8)).toBe(tileDigest(bytes, levels, 13, 4, 8));
    expect(tileDigest(subset, levels, 14, 8, 17)).toBeUndefined();
  } finally { await rm(path, { recursive: true, force: true }); }
});

it('checks the overview without fetching a full index and loads it once on a deeper zoom', async () => {
  const { index, bytes } = fixture();
  const fetcher = vi.fn(async (src: string) => new Response(src === index.url + '.gz'
    ? gzipSync(bytes) : src.includes('wrong') ? fresh : old));
  vi.stubGlobal('fetch', fetcher);
  const read = bakedTileReader('overview', index);
  const zoom = (host: string, level: number) => url(host).replace('/0/0_0', '/' + level + '/0_0');
  await read(zoom('first', 11), 'force-cache', signal);
  await read(zoom('second', 12), 'force-cache', signal);
  expect(fetcher.mock.calls.map(([src]) => src)).toEqual([zoom('first', 11)]);
  await expect(read(zoom('wrong', 11), 'reload', signal)).rejects.toThrow('does not match');
  await Promise.all([16, 17].map(level => read(zoom('first', level), 'force-cache', signal)));
  await vi.waitFor(() => expect(images.has('index/' + index.sha256)).toBe(true));
  expect(fetcher.mock.calls.filter(([src]) => src.startsWith(index.url))).toEqual([[index.url + '.gz', expect.anything()]]);
});

it('falls back to the verified file for a damaged embedded index', async () => {
  const { index, bytes } = fixture();
  index.overview.sha256 = '0'.repeat(64);
  const fetcher = vi.fn(async (src: string) => new Response(src === index.url + '.gz' ? gzipSync(bytes) : old));
  vi.stubGlobal('fetch', fetcher);
  await bakedTileReader('damaged', index)(url('first'), 'force-cache', signal);
  await vi.waitFor(() => expect(images.has('index/' + index.sha256)).toBe(true));
  expect(fetcher).toHaveBeenCalledWith(index.url + '.gz', expect.anything());
});

it.each(['gzip', 'decoded', 'missing', 'invalid digest', 'unsupported'])('accepts only the full index digest for %s', async mode => {
  const { index, bytes, count } = fixture();
  if (mode === 'unsupported') vi.stubGlobal('DecompressionStream', undefined);
  const fetcher = vi.fn(async (src: string) => {
    if (src === index.url || mode === 'decoded') return new Response(bytes);
    if (mode === 'missing') return new Response(null, { status: 404 });
    return new Response(gzipSync(mode === 'invalid digest' ? Buffer.alloc(bytes.length) : bytes));
  });
  vi.stubGlobal('fetch', fetcher);
  const verified = await downloadBakedIndex(index, count, 'daily');
  expect(verified && bytes.equals(verified)).toBe(true);
  const expected = mode === 'unsupported' ? [index.url] : mode === 'gzip' || mode === 'decoded' ?
    [index.url + '.gz'] : [index.url + '.gz', index.url];
  expect(fetcher.mock.calls.map(([src]) => src)).toEqual(expected);
});

it.each(['unreadable', 'damaged'])('repairs a %s stored index while serving visible tiles', async failure => {
  const bytes = hash(old);
  const index = { width: 1, height: 1, tileSize: 512, sha256: hash(bytes).toString('hex'), url: '/index.bin' };
  const cached = new Blob([failure === 'damaged' ? Buffer.alloc(bytes.length, 42) : bytes]);
  if (failure === 'unreadable')
    vi.spyOn(cached, 'arrayBuffer').mockRejectedValue(new DOMException('File unavailable', 'NotReadableError'));
  const key = 'index/' + index.sha256;
  images.set(key, { blob: cached });
  const fetcher = vi.fn(async (src: string) => new Response(src === index.url ? bytes : old));
  vi.stubGlobal('fetch', fetcher);
  const read = bakedTileReader('previous/middle/seed', index);
  expect(Buffer.from(await (await read(url('previous-daily'), 'force-cache', signal)).arrayBuffer())).toEqual(old);
  expect(fetcher).toHaveBeenCalledWith(index.url, expect.any(Object));
  await vi.waitFor(() => expect(images.get(key)?.blob).not.toBe(cached));
  expect(Buffer.from(await images.get(key)!.blob.arrayBuffer())).toEqual(bytes);
});

it('carries a promoted archive across hostnames and fetches a different publication at the same coordinate', async () => {
  const fetcher = vi.fn(async (src: string) => new Response(src.includes('third') ? fresh : old));
  vi.stubGlobal('fetch', fetcher);
  expect(await (await bakedTileReader('seed-a/left/rev1')(url('daily'), 'force-cache', signal)).arrayBuffer()).toEqual(old.buffer.slice(old.byteOffset, old.byteOffset+old.byteLength));
  await bakedTileReader('seed-a/left/rev1')(url('previous-daily'), 'force-cache', signal);
  const changed = await bakedTileReader('seed-c/left/rev2')(url('third'), 'force-cache', signal);
  expect(Buffer.from(await changed.arrayBuffer())).toEqual(fresh);
  expect(fetcher.mock.calls.map(([src]) => src)).toEqual([url('daily'), url('third')]);
});

it('replaces an unreadable cached WebP without making the next visit download it again', async () => {
  const missing = new Blob([old]);
  vi.spyOn(missing, 'slice').mockImplementation(() => {
    throw new DOMException('File unavailable', 'NotReadableError');
  });
  images.set('previous/middle/0/0/0', { blob: missing });
  const fetcher = vi.fn(async () => new Response(old));
  vi.stubGlobal('fetch', fetcher);
  const tile = url('previous-daily');
  for (let visit = 0; visit < 2; ++visit) {
    const read = bakedTileReader('previous/middle');
    const blob = await read(tile, 'force-cache', signal);
    expect(Buffer.from(await blob.arrayBuffer())).toEqual(old);
  }
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(tile, expect.any(Object));
});

it('reuses identical bytes from another seed, fetches changed pixels and rejects stale bytes during a retry', async () => {
  const first = hash(old), third = hash(fresh);
  const index = (data: Buffer) => ({ sha256: hash(data).toString('hex'), url: 'https://assets/' + hash(data).toString('hex'),
    width: 1, height: 1, tileSize: 512 });
  const firstIndex = index(first), thirdIndex = index(third);
  const fetcher = vi.fn(async (src: string) => {
    if (src === firstIndex.url) return new Response(first);
    if (src === thirdIndex.url) return new Response(third);
    return new Response(src.includes('third') ? fresh : old);
  });
  vi.stubGlobal('fetch', fetcher);
  await bakedTileReader('one', firstIndex)(url('day-one'), 'force-cache', signal);
  await vi.waitFor(() => expect(images.has('webp/' + first.toString('hex'))).toBe(true));
  await bakedTileReader('two', firstIndex)(url('day-two'), 'force-cache', signal);
  const thirdDay = bakedTileReader('three', thirdIndex);
  await thirdDay(url('day-third'), 'force-cache', signal);
  await vi.waitFor(() => expect(images.has('webp/' + third.toString('hex'))).toBe(true));
  expect(fetcher.mock.calls.map(([u]) => u).filter(u=>u.includes('webp'))).toEqual([url('day-one'), url('day-third')]);
  await expect(thirdDay(url('wrong'), 'reload', signal)).rejects.toThrow('does not match');
});

it('an unavailable optional index never delays the first tile', async () => {
  vi.stubGlobal('fetch', (src: string) => src.endsWith('.bin') ? new Promise(() => {}) : Promise.resolve(new Response(old)));
  const read = bakedTileReader('slot', { sha256: 'a'.repeat(64), url: 'https://a/index.bin', width: 1, height: 1, tileSize: 512 });
  expect((await read(url('first'), 'force-cache', signal)).size).toBe(old.length);
});

it('reuses a checked publication tile after an index timeout and retries only on a miss', async () => {
  const index = { width: 1, height: 1, tileSize: 512, sha256: 'a'.repeat(64), url: '/index.bin' };
  const fetcher = vi.fn(async (src: string) => {
    if (src === index.url) throw new DOMException('Timeout', 'TimeoutError');
    return new Response(old);
  });
  vi.stubGlobal('fetch', fetcher);
  await bakedTileReader('seed/rev', index)(url('daily'), 'force-cache', signal);
  await vi.waitFor(() => expect(images.has('seed/rev/0/0/0')).toBe(true));
  fetcher.mockClear();
  const read = bakedTileReader('seed/rev', index);
  expect(Buffer.from(await (await read(url('previous'), 'force-cache', signal)).arrayBuffer())).toEqual(old);
  expect(fetcher).not.toHaveBeenCalled();
  images.set('seed/rev/0/0/0', { blob: new Blob(['invalid']) });
  await read(url('previous'), 'force-cache', signal);
  expect(fetcher.mock.calls.map(([src]) => src)).toEqual([index.url, url('previous')]);
});

it('prefers a verified index over an older publication-key tile', async () => {
  const digest = hash(fresh);
  const index = { width: 1, height: 1, tileSize: 512, sha256: hash(digest).toString('hex'), url: '/index.bin' };
  images.set('index/' + index.sha256, { blob: new Blob([digest]) });
  images.set('webp/' + digest.toString('hex'), { blob: new Blob([fresh]) });
  images.set('seed/rev/0/0/0', { blob: new Blob([old]) });
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const result = await bakedTileReader('seed/rev', index)(url('previous'), 'force-cache', signal);
  expect(Buffer.from(await result.arrayBuffer())).toEqual(fresh);
  expect(fetcher).not.toHaveBeenCalled();
});

it('addresses each level row by row for a non-square pyramid', () => {
  const layout = bakedTileLayout(1025, 513, 512);
  const bytes = new Uint8Array(layout.count * 32);
  const level = layout.levels.length - 1;
  bytes.fill(0xab, (layout.count - 1) * 32);
  expect(tileDigest(bytes, layout.levels, level, 2, 1)).toBe('ab'.repeat(32));
  expect(tileDigest(bytes, layout.levels, level, 3, 1)).toBeUndefined();
});

it.each(['stalled', 'streaming', 'slow-peer', 'offscreen', 'panned', 'distant', 'cancelled', 'metered', 'save-data'])(
  'only interrupts a lone no-header detail request after a quick adjacent download (%s)', async scenario => {
    const { index, bytes, levels } = fixture();
    const large = Buffer.concat([old, Buffer.alloc(4096)]);
    const peer = levels[17].offset + 73 * levels[17].columns + 10;
    hash(large).copy(bytes, 32 * peer);
    index.sha256 = hash(bytes).toString('hex');
    images.set('index/' + index.sha256, { blob: new Blob([bytes]) });
    let visible = true;
    const reader = bakedTileReader('camera', index, undefined, () => visible);
    const controller = new AbortController();
    const address = (x: number) => 'https://daily/map_files/17/' + x + '_73.webp?v=publication';
    let both!: () => void, release!: (response: Response) => void, headers!: (response: Response) => void;
    const pending = new Promise<void>(resolve => { both = resolve; });
    let suspended!: AbortSignal, started = 0;
    vi.stubGlobal('fetch', vi.fn((input: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      if (input === address(10)) release = resolve;
      else {
        suspended = init.signal!;
        headers = resolve;
        suspended.addEventListener('abort', () => reject(suspended.reason));
      }
      if (++started === 2) both();
    })));
    if (scenario === 'metered') vi.stubGlobal('navigator', { onLine: true, connection: { saveData: true } });
    if (scenario === 'offscreen') vi.stubGlobal('document', { hidden: true });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const intent = reader(address(scenario === 'distant' ? 13 : 11), 'force-cache', controller.signal)
        .then(blob => blob.size, error => error.name);
      const nearby = reader(address(10), 'force-cache', signal);
      await pending;
      await vi.advanceTimersByTimeAsync(scenario === 'slow-peer' ? 1800 : 460);
      release(new Response(large));
      expect((await nearby).size).toBe(large.length);
      let finish!: () => void;
      if (scenario === 'streaming') headers(new Response(new ReadableStream({
        start(stream) { finish = () => { stream.enqueue(old); stream.close(); }; },
      })));
      if (scenario === 'panned') visible = false;
      if (scenario === 'save-data') vi.stubGlobal('navigator', { connection: { saveData: true } });
      if (scenario === 'cancelled') controller.abort();
      await vi.advanceTimersByTimeAsync(7000);
      if (scenario === 'stalled') {
        expect(await intent).toBe('TimeoutError');
        expect(controller.signal.aborted).toBe(false);
      } else if (scenario === 'cancelled') expect(await intent).toBe('AbortError');
      else {
        expect(suspended.aborted).toBe(false);
        if (scenario === 'streaming') finish(); else headers(new Response(old));
        expect(await intent).toBe(old.length);
      }
      expect(started).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  },
);
