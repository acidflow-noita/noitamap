// @vitest-environment node
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { bakedTileReader } from '../src/telescope/baked-tile-cache';
import { bakedTileLayout, tileDigest } from '../src/telescope/baked-tile-index';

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

it('addresses each level row by row for a non-square pyramid', () => {
  const layout = bakedTileLayout(1025, 513, 512);
  const bytes = new Uint8Array(layout.count * 32);
  const level = layout.levels.length - 1;
  bytes.fill(0xab, (layout.count - 1) * 32);
  expect(tileDigest(bytes, layout.levels, level, 2, 1)).toBe('ab'.repeat(32));
  expect(tileDigest(bytes, layout.levels, level, 3, 1)).toBeUndefined();
});
