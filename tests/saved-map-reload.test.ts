// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { clearSavedTerrainView, readTerrainView, restoreTerrainView, takeSavedTerrainRegion } from '../src/telescope/generated-view-cache';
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

it('shares one decode with the exact terrain drawer and preserves its ownership across overlay removal', async () => {
  vi.stubGlobal('OpenSeadragon', { Rect: class {} });
  const image = bitmap();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => image));
  const draw = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw } as any);
  get.mockResolvedValue({ meta: plan, blob: new Blob() });
  const v = { viewport: { getBounds: () => plan }, addOverlay: vi.fn(), removeOverlay: vi.fn(),
    addHandler: vi.fn(), removeHandler: vi.fn() };
  const restored = restoreTerrainView(v, 'seed');
  expect(await readTerrainView('seed', { ...plan, x: plan.x + 1 }, v)).toBeUndefined();
  expect(await readTerrainView('seed', plan, v)).toBe(image);
  expect(await restored).toBe(true);
  expect(get).toHaveBeenCalledOnce();
  expect(createImageBitmap).toHaveBeenCalledOnce();
  expect(draw).toHaveBeenCalledWith(image, 0, 0);
  clearSavedTerrainView(v);
  expect(v.removeOverlay).toHaveBeenCalledOnce();
  expect(image.close).not.toHaveBeenCalled();
});

it('restores the original world rectangle once when the user zooms during reload', async () => {
  vi.stubGlobal('OpenSeadragon', { Rect: class {} });
  const image = bitmap();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => image));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as any);
  get.mockResolvedValue({ meta: plan, blob: new Blob() });
  const bounds = vi.fn(() => plan);
  const viewer = { viewport: { getBounds: bounds }, addOverlay: vi.fn(), removeOverlay: vi.fn(),
    addHandler: vi.fn(), removeHandler: vi.fn() };
  expect(await restoreTerrainView(viewer, 'seed')).toBe(true);
  bounds.mockReturnValue({ ...plan, x: 70, width: 32 });
  expect(await takeSavedTerrainRegion('seed', viewer)).toEqual({ plan, image });
  expect(await takeSavedTerrainRegion('seed', viewer)).toBeUndefined();
  clearSavedTerrainView(viewer);
  expect(image.close).not.toHaveBeenCalled();
  expect(createImageBitmap).toHaveBeenCalledOnce();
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
