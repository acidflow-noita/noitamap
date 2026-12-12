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
function savedImage() {
  const element = document.createElement('img');
  Object.defineProperties(element, {
    naturalWidth: { value: plan.pixelWidth },
    naturalHeight: { value: plan.pixelHeight },
  });
  element.decode = vi.fn(async () => {});
  vi.stubGlobal('Image', class { constructor() { return element; } });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:saved-terrain');
    static revokeObjectURL = vi.fn();
  });
  return element;
}
afterEach(() => {
  liveSceneBitmaps.clear();
  localStorage.clear();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.clearAllMocks();
});

it('displays the decoded image without a canvas copy and hands it to the live terrain drawer once', async () => {
  vi.stubGlobal('OpenSeadragon', { Rect: class {} });
  const image = bitmap();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => image));
  const element = savedImage();
  const canvas = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
  get.mockResolvedValue({ meta: plan, blob: new Blob() });
  const wrapper = document.createElement('div');
  const v = { viewport: { getBounds: () => plan }, addOverlay: ({ element }: { element: HTMLElement }) => wrapper.appendChild(element), removeOverlay: vi.fn(),
    addHandler: vi.fn(), removeHandler: vi.fn() };
  const restored = restoreTerrainView(v, 'seed');
  expect(await restored).toBe(true);
  expect(wrapper.firstElementChild).toBe(element);
  expect(element.decode).toHaveBeenCalledOnce();
  expect(createImageBitmap).not.toHaveBeenCalled();
  expect(canvas).not.toHaveBeenCalled();
  expect(await readTerrainView('seed', { ...plan, x: plan.x + 1 }, v)).toBeUndefined();
  expect(await readTerrainView('seed', plan, v)).toBe(image);
  expect(get).toHaveBeenCalledOnce();
  expect(createImageBitmap).toHaveBeenCalledExactlyOnceWith(element);
  expect(wrapper.style.pointerEvents).toBe('none');
  clearSavedTerrainView(v);
  expect(v.removeOverlay).toHaveBeenCalledOnce();
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:saved-terrain');
  expect(image.close).not.toHaveBeenCalled();
});

it('restores the original world rectangle once when the user zooms during reload', async () => {
  vi.stubGlobal('OpenSeadragon', { Rect: class {} });
  const image = savedImage();
  vi.stubGlobal('createImageBitmap', vi.fn());
  get.mockResolvedValue({ meta: plan, blob: new Blob() });
  const bounds = vi.fn(() => plan);
  const viewer = { viewport: { getBounds: bounds }, addOverlay: vi.fn(), removeOverlay: vi.fn(),
    addHandler: vi.fn(), removeHandler: vi.fn() };
  expect(await restoreTerrainView(viewer, 'seed')).toBe(true);
  bounds.mockReturnValue({ ...plan, x: 70, width: 32 });
  expect(await takeSavedTerrainRegion('seed', viewer)).toEqual({ plan, image });
  expect(await takeSavedTerrainRegion('seed', viewer)).toBeUndefined();
  clearSavedTerrainView(viewer);
  expect(image.src).toBe('blob:saved-terrain');
  expect(createImageBitmap).not.toHaveBeenCalled();
});

it('only presents a saved wide view at a zoom that can use its pixels, including during a reload', async () => {
  vi.stubGlobal('OpenSeadragon', { Rect: class {}, Point: class {}, pixelDensityRatio: 2 });
  const image = savedImage();
  const wide = { ...plan, width: 512, height: 256, scale: 64 };
  get.mockResolvedValue({ meta: wide, blob: new Blob() });
  let pixelsPerWorld = 1, change: (() => void) | undefined;
  const viewer = { viewport: { getBounds: () => wide, deltaPixelsFromPointsNoRotate: () => ({ x: pixelsPerWorld }) },
    addOverlay: vi.fn(), removeOverlay: vi.fn(), removeHandler: vi.fn(),
    addHandler: (event: string, handle: () => void) => { if (event === 'viewport-change') change = handle; } };
  expect(await restoreTerrainView(viewer, 'seed')).toBe(false);
  expect(image.style.visibility).toBe('hidden');
  pixelsPerWorld = 1 / 128; change!();
  expect(image.style.visibility).toBe('visible');
  pixelsPerWorld *= 2; change!();
  expect(image.style.visibility).toBe('visible');
  pixelsPerWorld *= 1.1; change!();
  expect(image.style.visibility).toBe('hidden');
  expect(await takeSavedTerrainRegion('seed', viewer)).toEqual({ plan: wide, image });
  clearSavedTerrainView(viewer);
  expect(viewer.removeHandler).toHaveBeenCalledWith('viewport-change', change);
});

it('discards a pending image decode when the user switches seeds', async () => {
  const element = savedImage();
  let finish!: () => void;
  element.decode = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  get.mockResolvedValue({ meta: plan, blob: new Blob() });
  const viewer = { viewport: { getBounds: () => plan }, addOverlay: vi.fn(), removeOverlay: vi.fn(),
    addHandler: vi.fn(), removeHandler: vi.fn() };
  const restoring = restoreTerrainView(viewer, 'old');
  await vi.waitFor(() => expect(element.decode).toHaveBeenCalledOnce());
  clearSavedTerrainView(viewer);
  finish();
  expect(await restoring).toBe(false);
  expect(viewer.addOverlay).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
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
