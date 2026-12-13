// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { readTerrainView, takeSavedTerrainRegion } from '../src/telescope/generated-view-cache';
import { liveSceneBitmaps, restoreRecentSceneBitmaps } from '../src/telescope/recent-scene-bitmaps';

const { get, getCachedSceneBitmapsBulk } = vi.hoisted(() => ({ get: vi.fn(), getCachedSceneBitmapsBulk: vi.fn() }));
vi.mock('../src/telescope/map-image-cache', () => ({ MapImageCache: class { get = get; } }));
vi.mock('../src/telescope/tile-cache', () => ({ getCachedSceneBitmapsBulk }));
vi.mock('../src/telescope/cache-identity', () => ({ telescopeCacheKey: (key: string) => key }));
vi.mock('../src/telescope/telescope-cache-version', () => ({ TELESCOPE_VERSION: 'test' }));

const plan = { x: -20, y: 30, width: 8, height: 4, pixelWidth: 8, pixelHeight: 4, scale: 1 };
const bitmap = () => ({ width: 8, height: 4, close: vi.fn() });
afterEach(() => {
  liveSceneBitmaps.clear();
  localStorage.clear();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.clearAllMocks();
});

it('hands a matching terrain region to the renderer without exposing its cutouts as an overlay', async () => {
  const image = bitmap();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => image));
  get.mockResolvedValue({ meta: plan, blob: new Blob() });
  expect(await readTerrainView('seed', { ...plan, x: plan.x + 1 })).toBeUndefined();
  expect(createImageBitmap).not.toHaveBeenCalled();
  expect(await readTerrainView('seed', plan)).toBe(image);
  expect(await takeSavedTerrainRegion('seed')).toEqual({ plan, image });
  expect(document.querySelector('img')).toBeNull();
  expect(image.close).not.toHaveBeenCalled();
});

it('discards a malformed saved terrain bitmap before it reaches the camera', async () => {
  const image = { ...bitmap(), width: 128 };
  vi.stubGlobal('createImageBitmap', vi.fn(async () => image));
  get.mockResolvedValue({ meta: plan, blob: new Blob() });
  expect(await takeSavedTerrainRegion('seed')).toBeUndefined();
  expect(image.close).toHaveBeenCalledOnce();
});

it('decodes only the last matching seed’s cached artwork and releases a decode that finishes after replacement', async () => {
  const first = restoreRecentSceneBitmaps('regular', () => true);
  await first.ready;
  first.remember(['shop|biome=coalmine']);
  await restoreRecentSceneBitmaps('nightmare', () => true).ready;
  expect(getCachedSceneBitmapsBulk).not.toHaveBeenCalled();
  const key = 'shop|biome=coalmine', image = bitmap();
  getCachedSceneBitmapsBulk.mockResolvedValue(new Map([[key, { key, width: 8, height: 4, blob: new Blob() }]]));
  let current = true;
  vi.stubGlobal('createImageBitmap', vi.fn(async () => { current = false; return image; }));
  await restoreRecentSceneBitmaps('regular', () => current).ready;
  expect(image.close).toHaveBeenCalledOnce();
  expect(liveSceneBitmaps.acquire(key)).toBeUndefined();
  const ready = bitmap();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ready));
  await restoreRecentSceneBitmaps('regular', () => true).ready;
  const lease = liveSceneBitmaps.acquire(key);
  expect(lease?.bitmap).toBe(ready);
  lease?.release();
});

it('restores only missing artwork on a confirmed revisit, even with a full bitmap cache', async () => {
  const shared = bitmap(), old = { ...bitmap(), width: 4096 * 4096 - 32, height: 1 }, replacement = bitmap();
  liveSceneBitmaps.adopt('shared', shared as any).release();
  const lease = liveSceneBitmaps.adopt('old', old as any);
  expect(liveSceneBitmaps.stats.bytes).toBe(liveSceneBitmaps.maxBytes);
  restoreRecentSceneBitmaps('world-A', () => true).remember(['shared', 'missing', 'shared']);
  restoreRecentSceneBitmaps('world-B', () => true).remember(['old']);
  const opening = restoreRecentSceneBitmaps('world-A', () => true);
  expect(getCachedSceneBitmapsBulk).not.toHaveBeenCalled();
  getCachedSceneBitmapsBulk.mockResolvedValue(new Map([['missing', { key: 'missing', width: 8, height: 4, blob: new Blob() }]]));
  vi.stubGlobal('createImageBitmap', vi.fn(async () => replacement));
  opening.onGenerationHeader();
  await opening.ready;
  expect(getCachedSceneBitmapsBulk).toHaveBeenCalledExactlyOnceWith(['missing']);
  expect(liveSceneBitmaps.stats.entries).toBe(2);
  expect(liveSceneBitmaps.acquire('old')).toBeUndefined();
  expect(shared.close).not.toHaveBeenCalled();
  expect(old.close).not.toHaveBeenCalled();
  lease.release();
  expect(old.close).toHaveBeenCalledOnce();
});

it('bounds in-tab scene hints and persists only the most recent draw list', async () => {
  for (const seed of ['alpha', 'beta', 'gamma', 'delta'])
    restoreRecentSceneBitmaps(seed, () => true).remember([seed]);
  expect(JSON.parse(localStorage.getItem('noitamap-last-scene-bitmaps')!)).toEqual({ generation: 'delta', keys: ['delta'] });
  const opening = restoreRecentSceneBitmaps('alpha', () => true);
  opening.onGenerationHeader();
  await opening.ready;
  expect(getCachedSceneBitmapsBulk).not.toHaveBeenCalled();
});

it('takes ownership of worker-decoded artwork and closes stale transfers', async () => {
  const key = 'shop', image = bitmap(), stale = bitmap();
  const terminate = vi.fn();
  let current = true;
  vi.stubGlobal('createImageBitmap', vi.fn());
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onmessage!: (event: { data: unknown }) => void;
    postMessage({ keys, budget }: { keys: string[]; budget: number }) {
      expect(keys).toEqual([key]);
      expect(budget).toBeGreaterThan(0);
      queueMicrotask(() => this.onmessage({ data: { images: [[key, current ? image : stale]] } }));
    }
  });
  restoreRecentSceneBitmaps('seed', () => true).remember([key]);
  await restoreRecentSceneBitmaps('seed', () => current).ready;
  const lease = liveSceneBitmaps.acquire(key);
  expect(lease?.bitmap).toBe(image);
  lease?.release();
  liveSceneBitmaps.clear();
  const next = restoreRecentSceneBitmaps('seed', () => current);
  current = false;
  await next.ready;
  expect(stale.close).toHaveBeenCalledOnce();
  expect(liveSceneBitmaps.acquire(key)).toBeUndefined();
  expect(terminate).toHaveBeenCalledTimes(2);
  expect(getCachedSceneBitmapsBulk).not.toHaveBeenCalled();
});

it('immediately stops the worker when the user switches seeds', async () => {
  const terminate = vi.fn(), signal = new AbortController();
  const late = bitmap();
  let deliver!: () => void;
  vi.stubGlobal('createImageBitmap', vi.fn());
  vi.stubGlobal('Worker', class {
    terminate = terminate;
    onmessage!: (event: { data: unknown }) => void;
    postMessage() { deliver = () => this.onmessage({ data: { images: [['room', late]] } }); }
  });
  restoreRecentSceneBitmaps('seed', () => true).remember(['room']);
  const opening = restoreRecentSceneBitmaps('seed', () => !signal.signal.aborted, signal.signal);
  signal.abort();
  deliver();
  await opening.ready;
  expect(terminate).toHaveBeenCalledOnce();
  expect(late.close).toHaveBeenCalledOnce();
  expect(getCachedSceneBitmapsBulk).not.toHaveBeenCalled();
});

it('uses the in-page decoder when a worker cannot start', async () => {
  vi.stubGlobal('Worker', class { constructor() { throw new Error('unavailable'); } });
  const art = bitmap();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => art));
  getCachedSceneBitmapsBulk.mockResolvedValue(new Map([['room', { key: 'room', width: 8, height: 4, blob: new Blob() }]]));
  restoreRecentSceneBitmaps('seed', () => true).remember(['room']);
  await restoreRecentSceneBitmaps('seed', () => true).ready;
  const lease = liveSceneBitmaps.acquire('room');
  expect(lease?.bitmap).toBe(art);
  lease?.release();
});
