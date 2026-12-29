import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getTileData } from '../src/data_sources/tile_data';
import { readPublishedTile, regularPublication, snapshotURL } from '../src/regular-background/publication';

const definitions = getTileData('dynamic-main-branch');
const root = (url: string) => url.replace(/\.dzi$/, '_files/');
const entry = regularPublication(root(definitions[0].url))!;
const url = entry.primary + '11/0_1.webp?v=' + entry.version;
const mirror = snapshotURL(entry, url)!;
const image = () => new Response('pixels', { headers: { 'content-type': 'image/webp' } });
const fetchTile = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  entry.retryAt = 0;
  vi.stubGlobal('navigator', { onLine: true });
  vi.stubGlobal('fetch', fetchTile.mockReset());
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('matches only the published capture, world, tile path and exact version at all zoom levels', () => {
  expect(definitions).toHaveLength(3);
  for (const source of definitions) {
    const publication = regularPublication(root(source.url))!;
    expect(publication.version).toBe(source.versionHint);
    expect(new URL(publication.mirror).hostname).toMatch(/^[0-9a-f]{8}\.dynamic-main-branch-(left|middle|right)\.pages\.dev$/);
    for (let level = 0; level <= 17; level++) {
      const path = level + '/0_0.webp?v=' + source.versionHint;
      expect(snapshotURL(publication, publication.primary + path)).toBe(publication.mirror + path);
    }
  }
  expect(regularPublication(entry.primary.replace('/maps/', '/other/'))).toBeUndefined();
  for (const wrong of [url + '0', url + '&more=1', url.replace('11/', '18/'),
    url.replace('11/', '../11/'), url.replace(entry.primary, root(definitions[1].url)),
    url.replace(entry.version, 'previous'), url.split('?')[0]]) expect(snapshotURL(entry, wrong)).toBeUndefined();
});

it('shares only confirmed, byte-identical downloads and lets a stalled neighbor retry', async () => {
  const source = regularPublication(entry.primary)!;
  const a = source.primary + '17/0_0.webp?v=' + source.version;
  const b = source.primary + '17/1_0.webp?v=' + source.version;
  const digest = createHash('sha256').update('pixels').digest('hex');
  source.repeats.set(a, digest);
  source.repeats.set(b, digest);
  const read = (path: string, cache: RequestCache = 'default') =>
    readPublishedTile(source, path, snapshotURL(source, path)!, cache, new AbortController().signal);
  fetchTile.mockImplementation(async () => image());
  const [first, second] = await Promise.all([read(a), read(b)]);
  expect(second).toBe(first);
  expect(await read(b)).toBe(first);
  expect(fetchTile).toHaveBeenCalledOnce();
  await read(b, 'no-cache');
  expect(fetchTile).toHaveBeenCalledTimes(2);

  source.verified.clear();
  fetchTile.mockResolvedValueOnce(new Response('different'));
  const [changed, other] = await Promise.all([read(a), read(b)]);
  expect(await changed.text()).toBe('different');
  expect(await other.text()).toBe('pixels');
  expect(fetchTile.mock.calls.at(-1)![0]).toBe(b);

  fetchTile.mockImplementationOnce(delayed(1000));
  const slow = read(a), fallback = read(b);
  await vi.advanceTimersByTimeAsync(200);
  expect(await (await fallback).text()).toBe('pixels');
  await vi.advanceTimersByTimeAsync(800);
  await slow;

  source.verified.clear();
  fetchTile.mockImplementationOnce(delayed(180)).mockImplementationOnce(delayed(500));
  const original = read(a), retry = read(b);
  await vi.advanceTimersByTimeAsync(190);
  expect(await retry).toBe(await original);
  expect(fetchTile.mock.calls.at(-1)![1]!.signal!.aborted).toBe(true);
});

function delayed(ms: number) {
  return (_: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const timer = setTimeout(() => resolve(image()), ms);
    init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true });
  });
}

it('lets an already streaming body finish, even if it takes longer than the recovery interval', async () => {
  const response = image();
  vi.spyOn(response, 'blob').mockImplementation(() =>
    new Promise(resolve => setTimeout(() => resolve(new Blob(['complete'])), 4500)));
  fetchTile.mockResolvedValue(response);
  const result = readPublishedTile(entry, url, mirror, 'no-cache', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(4600);
  expect(await (await result).text()).toBe('complete');
  expect(fetchTile).toHaveBeenCalledExactlyOnceWith(url, { cache: 'no-cache', signal: expect.any(AbortSignal) });
});

it('tries only the pinned tile on a header stall and cancels the other download after success', async () => {
  fetchTile.mockImplementationOnce(delayed(30000)).mockResolvedValueOnce(image());
  const result = readPublishedTile(entry, url, mirror, 'default', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(2499);
  expect(fetchTile).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(await (await result).text()).toBe('pixels');
  expect(fetchTile).toHaveBeenCalledTimes(2);
  expect(fetchTile.mock.calls[1][0]).toBe(mirror);
  expect(fetchTile.mock.calls[0][1]?.signal?.aborted).toBe(true);
});

it('keeps a slow primary available if the snapshot responds with HTML or fails', async () => {
  fetchTile.mockImplementationOnce(delayed(3300)).mockResolvedValueOnce(new Response('<html/>'));
  const result = readPublishedTile(entry, url, mirror, 'default', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(3400);
  expect(await (await result).text()).toBe('pixels');
  expect(fetchTile).toHaveBeenCalledTimes(2);
});

it('does not race slow requests on metered connections', async () => {
  vi.stubGlobal('navigator', { connection: { saveData: true } });
  fetchTile.mockImplementationOnce(delayed(5300));
  const result = readPublishedTile(entry, url, mirror, 'default', new AbortController().signal);
  await vi.advanceTimersByTimeAsync(5400);
  expect(await (await result).text()).toBe('pixels');
  expect(fetchTile).toHaveBeenCalledOnce();
});

it.each([1000, 3000])('propagates camera cancellation at %i ms to all pending transfers', async elapsed => {
  const owner = new AbortController();
  fetchTile.mockImplementation(delayed(12000));
  const result = readPublishedTile(entry, url, mirror, 'default', owner.signal);
  await vi.advanceTimersByTimeAsync(elapsed);
  owner.abort();
  await expect(result).rejects.toBeTruthy();
  await vi.advanceTimersByTimeAsync(4000);
  expect(fetchTile).toHaveBeenCalledTimes(elapsed < 2500 ? 1 : 2);
  for (const [, options] of fetchTile.mock.calls) expect(options?.signal?.aborted).toBe(true);
});

it('uses the healthy snapshot for the next pan, then returns to the normal origin', async () => {
  fetchTile.mockImplementationOnce(delayed(30000)).mockImplementation(async () => image());
  const read = () => readPublishedTile(entry, url, mirror, 'default', new AbortController().signal);
  const first = read();
  await vi.advanceTimersByTimeAsync(2600);
  await first;
  await read();
  expect(fetchTile.mock.calls.map(([source]) => source)).toEqual([url, mirror, mirror]);
  await vi.advanceTimersByTimeAsync(30000);
  await read();
  expect(fetchTile.mock.calls.at(-1)![0]).toBe(url);
});

it('returns to the primary if the preferred snapshot is unavailable', async () => {
  entry.retryAt = Date.now() + 30000;
  fetchTile.mockResolvedValueOnce(new Response('missing', { status: 404 })).mockResolvedValueOnce(image());
  const data = await readPublishedTile(entry, url, mirror, 'default', new AbortController().signal);
  expect(await data.text()).toBe('pixels');
  expect(entry.retryAt).toBe(0);
  expect(fetchTile.mock.calls.map(([source]) => source)).toEqual([mirror, url]);
});
