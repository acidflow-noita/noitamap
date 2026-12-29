// @vitest-environment jsdom
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createCanvas, type Canvas } from '@napi-rs/canvas';
import definitions from '../src/data/tilesources.json';
import { attachSkyImage } from '../src/sky/overview-layer';
import { skyOverviewRect } from '../src/sky/overview';
import type { MatteRect } from '../src/sky/matte';
import { installStaticBackgroundResidency } from '../src/osd-static-background';
import { addBakedDZIsToOSD } from '../src/telescope/baked-dzi-loader';

vi.mock('../src/data_sources/overlays', () => ({ createOverlays: () => [] }));
// Synthetic legacy stamps can start the rollback path. The viewer fixture
// has no terrain archives or generation worker.
vi.mock('../src/telescope/telescope-osd-bridge', () => ({ ensurePersistentBiomeBackgrounds: vi.fn() }));
const versionRequest = vi.hoisted(() => ({
  pending: undefined as Promise<Record<string, string>> | undefined, checks: new Map<string, Promise<string | undefined>>(),
}));
vi.mock('../src/data_sources/tile_data', async importOriginal => {
  const original = await importOriginal<typeof import('../src/data_sources/tile_data')>();
  return { ...original, startMapVersionCheck: (mapName: keyof typeof definitions) => {
    const unconfirmed = new Set<string>();
    const cached = original.getCachedMapVersions(mapName, unconfirmed);
    const ready = versionRequest.pending ?? Promise.resolve(Object.fromEntries(
      Object.keys(cached).map(origin => [origin, 'current-test-version'])));
    const pending = new Map(Object.keys(cached).map(origin => [origin,
      versionRequest.checks.get(origin) ?? ready.then(versions => versions[origin])]));
    return { mapName, cached, unconfirmed, pending };
  } };
});
let OSD: any, AppOSD: any;
const native = new WeakMap<HTMLCanvasElement, Canvas>(), frames = new Map<number, FrameRequestCallback>();
const descriptors = new Map<string, PropertyDescriptor>();
let nextFrame = 0;
beforeAll(async () => {
  for (const key of ['width', 'height'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, key)!;
    descriptors.set(key, descriptor);
    Object.defineProperty(HTMLCanvasElement.prototype, key, { ...descriptor,
      set(value) { descriptor.set!.call(this, value); const canvas = native.get(this); if (canvas) canvas[key] = value; },
    });
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function(this: HTMLCanvasElement) {
    let canvas = native.get(this);
    if (!canvas) {
      canvas = createCanvas(this.width || 1, this.height || 1); native.set(this, canvas);
      const context = canvas.getContext('2d'), draw = context.drawImage;
      context.drawImage = function(source: any, ...args: any[]) {
        return (draw as any).call(this, native.get(source) ?? source, ...args);
      };
    }
    return canvas.getContext('2d') as any;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(512);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(512);
  OSD = (await import('openseadragon')).default;
  vi.stubGlobal('OpenSeadragon', OSD);
  vi.stubGlobal('localStorage', { getItem: () => null });
  ({ AppOSD } = await import('../src/app_osd'));
  OSD.pixelDensityRatio = 1;
  vi.spyOn(OSD, 'requestAnimationFrame').mockImplementation((callback: any) => {
    frames.set(++nextFrame, callback); return nextFrame;
  });
  vi.spyOn(OSD, 'cancelAnimationFrame').mockImplementation((id: any) => { frames.delete(id); });
});
afterAll(() => {
  for (const [key, descriptor] of descriptors) Object.defineProperty(HTMLCanvasElement.prototype, key, descriptor);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
function draw(viewer: any) {
  viewer.forceRedraw();
  const callbacks = [...frames.values()]; frames.clear();
  for (const callback of callbacks) callback(performance.now());
}

it.each(['frame', 'hidden', 'remove', 'dispose', 'timeout'] as const)(
  'holds opening static blobs through a version reset and releases on %s', async reason => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const viewer = Object.assign(new OSD.EventSource(), {
      drawer: { getType: () => 'canvas' },
      tileCache: { _freeOldRecordRoutine() {} },
      world: Object.assign(new OSD.EventSource(), { getItemCount: () => 0 }),
    });
    const dispose = installStaticBackgroundResidency(viewer);
    const item = { source: { __staticBackground: true } };
    const invalidate = (tiledImage = item, type = 'rasterBlob') =>
      viewer.raiseEventAwaiting('tile-invalidated', { tiledImage, tile: { getCache: () => ({ type }) } });
    try {
      const ready = vi.fn();
      const first = invalidate().then(ready);
      viewer.world.getIndexOfItem = () => -1;
      viewer.raiseEvent('map-source-version-change', { item });
      const second = invalidate().then(ready);
      await invalidate(item, 'context2d');
      await invalidate({ source: { __staticBackground: false } });
      expect(ready).not.toHaveBeenCalled();
      switch (reason) {
        case 'frame': vi.advanceTimersToNextFrame(); break;
        case 'hidden':
          hidden.mockReturnValue(true);
          document.dispatchEvent(new Event('visibilitychange'));
          hidden.mockReturnValue(false);
          break;
        case 'remove': viewer.world.raiseEvent('remove-item', { item }); break;
        case 'dispose': dispose(); break;
        case 'timeout': vi.advanceTimersByTime(500); break;
      }
      await Promise.all([first, second]);
      expect(ready).toHaveBeenCalledTimes(2);
      await invalidate();
      expect(vi.getTimerCount()).toBe(0);
    } finally { dispose(); hidden.mockRestore(); vi.useRealTimers(); }
  });

const color = [48, 112, 176, 255];
function paint(job: any, tint = color, transparentHalf = false) {
  const source = job.source, { level, x, y } = job.tile;
  const bounds = source.getTileBounds(level, x, y, true);
  const canvas = createCanvas(bounds.width, bounds.height), context = canvas.getContext('2d');
  context.fillStyle = `rgb(${tint.slice(0, 3).join(',')})`;
  context.fillRect(0, 0, canvas.width, canvas.height);
  if (transparentHalf) {
    const scale = source.getLevelScale(level);
    context.clearRect(-x * source.getTileWidth(level), -y * source.getTileHeight(level),
      source.width * scale / 2, source.height * scale);
  }
  queueMicrotask(() => job.finish(context, null, 'context2d'));
}
async function appFixture(options: { hold?: boolean; loaderLimit?: number; ajax?: boolean; zoom?: number; auto?: boolean } = {}) {
  const mount = document.createElement('div'); document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer, requests: any[] = [];
  let hold = !!options.hold;
  if (options.loaderLimit !== undefined) viewer.imageLoader.jobLimit = options.loaderLimit;
  const sources = definitions['dynamic-main-branch'].map(entry => {
    const image = JSON.parse(entry.dziContent).Image;
    const source = new OSD.DziTileSource({ width: +image.Size.Width, height: +image.Size.Height,
      tileSize: +image.TileSize, tileOverlap: +image.Overlap, fileFormat: image.Format,
      tilesUrl: entry.url.replace(/\.dzi$/, '_files/'), Image: image });
    source.downloadTileStart = (job: any) => { requests.push(job); if (!hold) paint(job); };
    return source;
  });
  // Keep actual AppOSD setMap/version binding/add-item placement and the real
  // Viewer/OSD loader/cache/drawer. Only DZI discovery and tile I/O are local.
  app.open = () => viewer.open(options.ajax ? sources.map(tileSource => ({ tileSource, loadTilesWithAjax: true })) : sources);
  await app.setMap('dynamic-main-branch', options.auto ? undefined : { x: 0, y: 5120, zoom: options.zoom ?? 1 / 1024 });
  viewer.autoResize = false;
  return { app, viewer, requests, sources,
    complete() { hold = false; for (const job of requests) if (job.jobId) paint(job); },
    close() { viewer.destroy(); mount.remove(); frames.clear(); } };
}

it('opens and requests map pixels while version metadata is pending, then refreshes only static URLs', async () => {
  let release!: (versions: Record<string, string>) => void;
  versionRequest.pending = new Promise(resolve => { release = resolve; });
  const f = await appFixture();
  try {
    expect(f.viewer.isOpen()).toBe(true);
    await vi.waitFor(() => expect(f.requests.length).toBeGreaterThan(0));
    const position = f.app.getZoomPos();
    const count = f.viewer.world.getItemCount();
    const item = f.viewer.world.getItemAt(0);
    const source = item.source;
    const level = source.getClosestLevel(), tiles = source.getNumTiles(level);
    const oldTile = item._getTile(0, 0, level, OSD.now(), tiles);
    const last = f.sources[2]; last.__bakedDzi = true; last.queryParams = '?v=bake-owned';
    release(Object.fromEntries(definitions['dynamic-main-branch'].map(entry => [new URL(entry.url).origin, 'updated-version'])));
    await vi.waitFor(() => expect(source.queryParams).toBe('?v=updated-version'));
    const refreshedTile = item._getTile(0, 0, level, OSD.now(), tiles);
    expect(refreshedTile).not.toBe(oldTile);
    expect(refreshedTile.getUrl()).toContain('v=updated-version');
    expect(last.queryParams).toBe('?v=bake-owned');
    expect(f.viewer.world.getItemCount()).toBe(count);
    expect(f.app.getZoomPos()).toEqual(position);
    expect(f.viewer.staticBackgroundResidency.reservedBytes).toBeLessThanOrEqual(24 * 1024 * 1024);
  } finally { versionRequest.pending = undefined; f.close(); }
});

it.each(['same', 'changed', 'unavailable', 'missing'] as const)(
  'revalidates the opening URL with a %s version hint while another world is pending', async scenario => {
    const primary = definitions['dynamic-main-branch'][0], original = primary.versionHint;
    primary.versionHint = scenario === 'missing' ? '' : 'last:seen';
    const origin = new URL(primary.url).origin;
    let publish!: (version?: string) => void;
    versionRequest.pending = new Promise(() => {});
    versionRequest.checks.set(origin, new Promise(resolve => { publish = resolve; }));
    const fetchTile = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, options) =>
      new Promise((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true })));
    const f = await appFixture({ ajax: true });
    try {
      const item = f.viewer.world.getItemAt(0), source = item.source;
      const level = source.getClosestLevel(), count = source.getNumTiles(level);
      const first = item._getTile(0, 0, level, OSD.now(), count);
      const reset = vi.spyOn(item, 'reset'), queued = source.getTileUrl(level, 0, 0);
      const initial = scenario === 'missing' ? queued : queued.split('?')[0] + '?v=last%3Aseen';
      await vi.waitFor(() => expect(fetchTile).toHaveBeenCalledWith(initial,
        { cache: 'no-cache', signal: expect.any(AbortSignal) }));
      expect(source.getTileUrl(level, 0, 0)).toBe(queued);
      const next = scenario === 'unavailable' ? undefined : scenario === 'same' ? 'last:seen' : 'published:origin';
      publish(next);
      await Promise.resolve();
      const expected = next ? queued.split('?')[0] + '?v=' + encodeURIComponent(next) : queued;
      await vi.waitFor(() => expect(source.getTileUrl(level, 0, 0)).toBe(expected));
      expect(reset).toHaveBeenCalledTimes(scenario === 'changed' ? 1 : 0);
      expect(item._getTile(0, 0, level, OSD.now(), count) === first).toBe(scenario !== 'changed');
      expect(f.sources[1].queryParams).not.toBe('?v=published%3Aorigin');
      const job = { src: queued, timeout: 5000, userData: {} as any };
      const request = source.downloadTileStart(job);
      expect(fetchTile).toHaveBeenLastCalledWith(next ? expected : initial,
        { cache: 'no-cache', signal: expect.any(AbortSignal) });
      job.userData.request.abort();
      await request;
      expect(job.userData.request).toBeUndefined();
    } finally {
      primary.versionHint = original;
      versionRequest.checks.clear();
      versionRequest.pending = undefined;
      f.close();
      fetchTile.mockRestore();
    }
  });

it('reports current tile loading to late subscribers, including an already painted map', async () => {
  const f = await appFixture({ hold: true });
  try {
    draw(f.viewer);
    const loading = vi.fn();
    f.app.onLoading(loading);
    expect(loading).toHaveBeenLastCalledWith(true);
    f.complete();
    await vi.waitFor(() => {
      draw(f.viewer);
      expect(loading).toHaveBeenLastCalledWith(false);
    });
    const late = vi.fn();
    f.app.onLoading(late);
    expect(late).toHaveBeenCalledExactlyOnceWith(false);
  } finally { f.close(); }
});

it('loads the POI destination at native resolution before the camera leaves the overview', async () => {
  const f = await appFixture(), { viewer } = f;
  try {
    const vp = viewer.viewport, residency = viewer.staticBackgroundResidency;
    vp.fitBounds(new OSD.Rect(-25000, -20000, 50000, 50000), true);
    await vi.waitFor(() => { draw(viewer); expect(residency.readyTiles).toBe(21); });
    const native: any[] = [];
    for (const source of f.sources) source.downloadTileStart = (job: any) => {
      if (job.tile.level === source.maxLevel) native.push(job.tile);
      paint(job);
    };
    const release = residency.prepareFlight({ x: 14656, y: 7056, zoom: 1 / 512 });
    await vi.waitFor(() => expect(native.length).toBeGreaterThan(0));
    expect(vp.getBounds(true).width).toBeGreaterThan(40000);
    release();
  } finally { f.close(); }
});

it('leads a sustained desktop drag diagonally by at most two native tiles without gating readiness', async () => {
  const touch = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
  Object.defineProperty(navigator, 'maxTouchPoints', { value: 0, configurable: true });
  const f = await appFixture(), { viewer } = f, vp = viewer.viewport, residency = viewer.staticBackgroundResidency;
  const pending: any[] = [];
  try {
    Object.assign(f.sources[0], { __instantViewport: true, canPresentTerrain: () => true });
    vp.zoomTo(1 / 192, null, true);
    vp.panTo(new OSD.Point(168, 168), true);
    await vi.waitFor(() => { draw(viewer); expect(residency.cameraComplete()).toBe(true); });
    for (const source of f.sources) source.downloadTileStart = (job: any) => {
      if (job.tile.level === source.maxLevel) pending.push(job);
      else paint(job);
    };
    viewer.addHandler('pan', residency.prepareCamera);
    const move = async (x: number) => { vp.panTo(new OSD.Point(x, x), true); await Promise.resolve(); };
    await move(168); await move(204);
    expect(pending).toHaveLength(0);
    await move(240); await move(276);
    expect(pending.map(job => [job.tile.x, job.tile.y])).toContainEqual([36, 63]);
    expect(pending.length).toBeLessThanOrEqual(2);
    expect(residency.cameraComplete()).toBe(true);
  } finally {
    if (touch) Object.defineProperty(navigator, 'maxTouchPoints', touch);
    else Reflect.deleteProperty(navigator, 'maxTouchPoints');
    for (const job of pending) paint(job);
    f.close();
  }
});

it('leads the newly exposed row when panning faster than the zoom expands', async () => {
  const touch = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
  Object.defineProperty(navigator, 'maxTouchPoints', { value: 0, configurable: true });
  const f = await appFixture(), { viewer } = f, vp = viewer.viewport, residency = viewer.staticBackgroundResidency;
  try {
    Object.assign(f.sources[0], { __instantViewport: true, canPresentTerrain: () => true });
    const move = async (x: number, width: number) => {
      vp.zoomTo(1 / width, null, true);
      vp.panTo(new OSD.Point(x, 168), true);
      residency.prepareCamera();
      await Promise.resolve(); await Promise.resolve();
    };
    await move(168, 192);
    await vi.waitFor(() => { draw(viewer); expect(residency.cameraComplete()).toBe(true); });
    f.requests.length = 0;
    const row = () => f.requests.filter(job => job.tile.level === f.sources[0].maxLevel && job.tile.y === 61);
    await move(204, 204);
    expect(row()).toHaveLength(0);
    await move(240, 216);
    expect(row().some(job => job.tile.x === 36)).toBe(true);
    expect(f.requests.length).toBeLessThanOrEqual(8);
  } finally {
    if (touch) Object.defineProperty(navigator, 'maxTouchPoints', touch);
    else Reflect.deleteProperty(navigator, 'maxTouchPoints');
    f.close();
  }
});

it('prepares the next detail level only after sustained desktop zoom out', async () => {
  const touch = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
  Object.defineProperty(navigator, 'maxTouchPoints', { value: 0, configurable: true });
  const f = await appFixture(), { viewer } = f, vp = viewer.viewport, residency = viewer.staticBackgroundResidency;
  try {
    Object.assign(f.sources[0], { __instantViewport: true, canPresentTerrain: () => true });
    vp.zoomTo(1 / 432, null, true);
    await vi.waitFor(() => { draw(viewer); expect(residency.cameraComplete()).toBe(true); });
    f.requests.length = 0;
    const step = async (width: number) => {
      vp.zoomTo(1 / width, null, true);
      residency.prepareCamera();
      await Promise.resolve(); await Promise.resolve();
    };
    const lower = () => f.requests.filter(job => job.tile.level === f.sources[0].maxLevel - 1);
    await step(432); await step(448);
    expect(lower()).toHaveLength(0);
    await step(464);
    expect(lower().length).toBeGreaterThan(0);
    expect(lower().length).toBeLessThanOrEqual(16);
  } finally {
    if (touch) Object.defineProperty(navigator, 'maxTouchPoints', touch);
    else Reflect.deleteProperty(navigator, 'maxTouchPoints');
    f.close();
  }
});

it('loads native destination tiles while displaying a wide view and releases navigation after a missing tile', async () => {
  const f = await appFixture(), { viewer } = f;
  const pending: any[] = [];
  try {
    const vp = viewer.viewport, residency = viewer.staticBackgroundResidency;
    vp.fitBounds(new OSD.Rect(-25000, -20000, 50000, 50000), true);
    await vi.waitFor(() => { draw(viewer); expect(residency.readyTiles).toBe(21); });
    for (const source of f.sources) source.downloadTileStart = (job: any) => {
      if (job.tile.level === source.maxLevel) pending.push(job);
      else paint(job);
    };
    const close = new OSD.Rect(14400, 6800, 512, 512);
    vp.fitBounds(close, false);
    residency.prepareCamera();
    await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
    expect(vp.getBounds(true).width).toBeGreaterThan(40000);
    vp.fitBounds(close, true);
    expect(residency.cameraReady()).toBe(false);
    for (const source of f.sources) source.downloadTileStart = paint;
    const missing = pending.shift();
    missing.fail('Missing background tile');
    for (const job of pending) paint(job);
    await vi.waitFor(() => expect(residency.cameraReady()).toBe(true));
    expect(missing.tile.exists).toBe(false);
    expect(residency.cameraComplete()).toBe(false);
  } finally { f.close(); }
});

for (const trigger of ['controls', 'wheel', 'terrain', 'restore-wheel', 'restore-terrain']) {
  it('admits detail before the second static overview until ' + trigger, async () => {
    const nav = document.createElement('nav');
    nav.className = 'mapNavbar';
    nav.setAttribute('data-navbar-loading', '');
    document.body.appendChild(nav);
    const f = await appFixture({ zoom: 1 / 256 });
    try {
      const levels = () => [...new Set(f.requests.map(job => job.tile.level))].sort((a, b) => a - b);
      const stats = f.viewer.staticBackgroundResidency;
      await vi.waitFor(() => {
        expect(stats.cameraReady()).toBe(true);
        expect(stats.cameraComplete()).toBe(true);
        expect(stats.readyTiles).toBe(3);
      });
      expect(levels()).toEqual([9, 17]);
      expect(stats.tiles).toBe(21);
      if (trigger.startsWith('restore-')) {
        stats.prioritizeRestore();
        nav.removeAttribute('data-navbar-loading');
        await new Promise(done => setTimeout(done, 20));
        expect(levels()).toEqual([9, 17]);
      }
      if (trigger === 'controls') nav.removeAttribute('data-navbar-loading');
      if (trigger.endsWith('wheel')) window.dispatchEvent(new WheelEvent('wheel'));
      if (trigger.endsWith('terrain')) f.viewer.raiseEvent('terrain-ready', {});
      await vi.waitFor(() => {
        expect(stats.pending).toBe(0);
        expect(stats.readyTiles).toBe(21);
      });
      expect(levels()).toEqual([9, 11, 17]);
    } finally { f.close(); nav.remove(); }
  });
}

it('starts only the overview and visible native detail while first-frame downloads are pending', async () => {
  const f = await appFixture({ hold: true, zoom: 1 / 256 });
  try {
    const levels = () => [...new Set(f.requests.map(job => job.tile.level))].sort((a, b) => a - b);
    await vi.waitFor(() => expect(levels()).toContain(17));
    draw(f.viewer);
    expect(levels()).toEqual([9, 11, 17]);
    f.complete();
    await vi.waitFor(() => expect(f.viewer.staticBackgroundResidency.cameraReady()).toBe(true));
  } finally { f.complete(); f.close(); }
});

it('prepares the automatically fitted opening camera on links without coordinates', async () => {
  const f = await appFixture({ auto: true });
  try {
    // OSD has not received a frame yet. The visible level between the two
    // pinned fallbacks must already be available for this 512px viewport.
    await vi.waitFor(() => {
      expect(f.viewer.staticBackgroundResidency.pending).toBe(0);
      expect(f.requests.some(job => job.tile.level === 10)).toBe(true);
    });
    draw(f.viewer);
    expect(f.viewer.staticBackgroundResidency.cameraReady()).toBe(true);
  } finally { f.close(); }
});

it('starts the opening baked camera while the static camera is still downloading', async () => {
  const f = await appFixture({ hold: true, zoom: 1 / 65536 });
  const { viewer } = f, residency = viewer.staticBackgroundResidency;
  const jobs: any[] = [];
  let pause = true;
  try {
    const layers = await Promise.all([-1, 0, 1].map(pw => {
      const source = new OSD.DziTileSource({ width: 35840, height: 73728, tileSize: 512, tileOverlap: 0,
        fileFormat: 'webp', tilesUrl: 'https://daily-' + pw + '.test/map_files/' });
      source.downloadTileStart = (job: any) => { jobs.push(job); if (!pause) paint(job); };
      return new Promise<any>(resolve => viewer.addTiledImage({
        tileSource: source, x: pw * 35840 - 17920, y: -31744, width: 35840,
        success: ({ item }: any) => {
          item.source.__bakedDzi = true;
          item.source.queryParams = '?v=camera';
          resolve(item);
        },
      }));
    }));
    await vi.waitFor(() => {
      for (const layer of layers) expect(jobs.some(j => j.source === layer.source && j.tile.level === 11)).toBe(true);
    });
    draw(viewer);
    expect(jobs.every(job => job.src.endsWith('?v=camera'))).toBe(true);
    expect([...f.requests, ...jobs].some(job => job.tile.level === 10)).toBe(false);
    pause = false;
    f.complete();
    for (const job of jobs) if (job.jobId) paint(job);
    await vi.waitFor(() => {
      expect(residency.pending).toBe(0);
      expect(residency.readyTiles).toBe(42);
    });
  } finally { pause = false; f.complete(); f.close(); }
});

it('keeps every static world covered after a deep-link open and through unrelated cache eviction', async () => {
  const f = await appFixture(), { viewer } = f;
  try {
    await vi.waitFor(() => {
      expect(viewer.staticBackgroundResidency.images).toBe(3);
      expect(viewer.staticBackgroundResidency.pending).toBe(0);
      expect(viewer.staticBackgroundResidency.readyTiles).toBe(21);
    });
    expect(f.sources.every(source => source.__staticBackground)).toBe(true);
    expect(f.requests.every(job => job.src.endsWith('?v=current-test-version'))).toBe(true);
    expect(viewer.staticBackgroundResidency.decodedBytes).toBeLessThan(9 * 1024 * 1024);
    const items = Array.from({ length: 3 }, (_, i) => viewer.world.getItemAt(i));
    const overviews = items.flatMap((item: any) => viewer.tileCache.getLoadedTilesFor(item)
      .filter((tile: any) => tile.level <= item.source.getClosestLevel() + 2));
    expect(overviews).toHaveLength(21);
    // No draw has run. Destination detail should already be resident along
    // with the small pinned world views, without loading intermediate levels.
    expect(viewer.staticBackgroundResidency.cameraReady()).toBe(true);
    const requests = f.requests.map(job => job.tile.level);
    expect([...new Set(requests)].sort((a, b) => a - b)).toEqual([9, 11, 17]);
    console.info('[Static background residency]', { worlds: viewer.staticBackgroundResidency.images,
      tiles: viewer.staticBackgroundResidency.readyTiles, decodedBytes: viewer.staticBackgroundResidency.decodedBytes });

    const middle: any = items[0];
    const fine = middle._getTile(35, 72, 17, OSD.now(), middle.source.getNumTiles(17));
    expect(fine.loaded).toBe(true);

    // No new detail may arrive during the zoom-out; the overview was loaded
    // even for offscreen PWs and is still sufficient to avoid black holes.
    for (const item of items as any[]) item._loadTile = vi.fn();
    viewer.viewport.fitBounds(new OSD.Rect(0, 5120, 512, 512), true);
    draw(viewer);
    expect(middle._lastDrawn.some((info: any) => info.tile === fine)).toBe(true);
    expect([...viewer.drawer.context.getImageData(256, 256, 1, 1).data]).toEqual(color);
    for (const x of [-50000, -12000, 24000]) {
      viewer.viewport.fitBounds(new OSD.Rect(x, -18000, 24000, 24000), true);
      draw(viewer);
      for (const point of [[32, 32], [256, 256], [480, 480]])
        expect([...viewer.drawer.context.getImageData(...point, 1, 1).data]).toEqual(color);
    }

    // The incoming tiny source has cutoff=0. Vanilla OSD therefore evicts
    // level-nine background overviews despite their own higher cutoff.
    viewer.tileCache._maxCacheItemCount = 8;
    const other = new OSD.TileSource({ width: 64, height: 1, tileSize: 1, minLevel: 0, maxLevel: 6 });
    other.getTileUrl = (level: number, x: number, y: number) => `pressure://${level}/${x}/${y}`;
    other.downloadTileStart = paint;
    const pressure = await new Promise<any>(resolve => viewer.addTiledImage({ tileSource: other, x: 1000000, width: 64,
      success: (event: any) => resolve(event.item) }));
    for (const tile of overviews) tile.beingDrawn = false;
    for (let x = 0; x < 40; x++) {
      const tile = pressure._getTile(x, 0, 6, OSD.now(), other.getNumTiles(6));
      pressure._loadTile(tile, OSD.now());
      await vi.waitFor(() => expect(tile.loaded).toBe(true));
    }
    expect(overviews.every(tile => tile.loaded && tile.getCache())).toBe(true);
    expect(viewer.staticBackgroundResidency.readyTiles).toBe(21);
    viewer.viewport.fitBounds(new OSD.Rect(-12000, -18000, 24000, 24000), true);
    draw(viewer);
    expect([...viewer.drawer.context.getImageData(256, 256, 1, 1).data]).toEqual(color);
    for (const item of items) viewer.world.removeItem(item);
    expect(viewer.staticBackgroundResidency.images).toBe(0);
    expect(viewer.staticBackgroundResidency.decodedBytes).toBe(0);
    expect(viewer.staticBackgroundResidency.pending).toBe(0);
  } finally { f.close(); }
});

it.each(['daily', 'previous-daily'] as const)('keeps %s covered on the first zoom-out without waiting for new detail tiles', async prefix => {
  const f = await appFixture(), { viewer } = f;
  const bakedColor = [192, 80, 48, 255], items: any[] = [], requests: any[] = [];
  const placements = [-1, 0, 1].map(pw => ({
    pw, x: -17920 + pw * 35840, y: -31744, width: 35840,
    dziUrl: `https://${prefix}-${['left', 'middle', 'right'][pw + 1]}.acidflow.stream/map.dzi`, bust: `${prefix}-bake`,
  }));
  const originalAdd = viewer.addTiledImage.bind(viewer);
  // Keep the real baked loader's success tags, versioning and OSD event order;
  // supply local DZI metadata and painted tile responses instead of network I/O.
  const add = vi.spyOn(viewer, 'addTiledImage').mockImplementation((options: any) => {
    if (typeof options.tileSource !== 'string') return originalAdd(options);
    const source = new OSD.DziTileSource({ width: 35840, height: 73728, tileSize: 512,
      tileOverlap: 0, fileFormat: 'webp', tilesUrl: options.tileSource.replace(/\.dzi$/, '_files/') });
    source.downloadTileStart = (job: any) => { requests.push(job); paint(job, bakedColor, true); };
    return originalAdd({ ...options, tileSource: source });
  });
  try {
    addBakedDZIsToOSD(viewer, placements, item => items.push(item));
    await vi.waitFor(() => {
      expect(items).toHaveLength(3);
      expect(viewer.staticBackgroundResidency.pending).toBe(0);
    });
    const middle = items[0];
    const fine = middle._getTile(35, 72, 17, OSD.now(), middle.source.getNumTiles(17));
    expect(fine.loaded).toBe(true);
    const detail = requests.filter(job => job.tile.level > 11);
    expect(detail.length).toBeGreaterThan(0);
    expect(detail.every(job => job.source === middle.source && job.tile.level === 17)).toBe(true);
    expect(requests.some(job => job.tile.level === 10)).toBe(false);
    // Hold every further tile request through rapid zoom changes and pans.
    // Only the resident whole-map coverage and opening detail can be drawn.
    for (let i = 0; i < viewer.world.getItemCount(); i++) viewer.world.getItemAt(i)._loadTile = vi.fn();
    viewer.viewport.fitBounds(new OSD.Rect(0, 5120, 512, 512), true);
    draw(viewer);
    expect([...viewer.drawer.context.getImageData(256, 256, 1, 1).data]).toEqual(bakedColor);
    for (const pw of [0, -1, 1, 0]) {
      for (const width of [24000, 2048, 8192, 24000]) {
        viewer.viewport.fitBounds(new OSD.Rect(pw * 35840 - width / 2, 5120 - width / 2, width, width), true);
        draw(viewer);
        // Transparent bake pixels must reveal the original static background;
        // opaque biome pixels must retain baked coverage, including offscreen PWs.
        expect([...viewer.drawer.context.getImageData(64, 256, 1, 1).data]).toEqual(color);
        expect([...viewer.drawer.context.getImageData(448, 256, 1, 1).data]).toEqual(bakedColor);
      }
    }
    expect(items.every(item => item.source.__bakedDzi && !item.source.__staticBackground)).toBe(true);
    expect(requests.every(job => job.src.endsWith(`?v=${prefix}-bake`))).toBe(true);
    expect(viewer.staticBackgroundResidency.images).toBe(6);
    expect(viewer.staticBackgroundResidency.readyTiles).toBe(42);
    expect(viewer.staticBackgroundResidency.reservedBytes).toBeLessThanOrEqual(24 * 1024 * 1024);

    // Other overlays must not evict the baked fallback between camera frames.
    const overviews = items.flatMap(item => viewer.tileCache.getLoadedTilesFor(item).filter((tile: any) => tile.level <= 11));
    expect(overviews).toHaveLength(21);
    viewer.tileCache._maxCacheItemCount = 8;
    const other = new OSD.TileSource({ width: 32, height: 1, tileSize: 1, minLevel: 0, maxLevel: 5 });
    other.getTileUrl = (level: number, x: number, y: number) => `baked-pressure://${prefix}/${level}/${x}/${y}`;
    other.downloadTileStart = paint;
    const pressure = await new Promise<any>(resolve => viewer.addTiledImage({ tileSource: other, x: 1000000, width: 32,
      success: (event: any) => resolve(event.item) }));
    for (const tile of overviews) tile.beingDrawn = false;
    for (let x = 0; x < 16; x++) {
      const tile = pressure._getTile(x, 0, 5, OSD.now(), other.getNumTiles(5));
      pressure._loadTile(tile, OSD.now());
      await vi.waitFor(() => expect(tile.loaded).toBe(true));
    }
    expect(overviews.every(tile => tile.loaded && tile.getCache())).toBe(true);
    draw(viewer);
    expect([...viewer.drawer.context.getImageData(448, 256, 1, 1).data]).toEqual(bakedColor);
    for (const item of items) viewer.world.removeItem(item);
    expect(viewer.staticBackgroundResidency.images).toBe(3);
    expect(viewer.staticBackgroundResidency.readyTiles).toBe(21);
    expect(viewer.staticBackgroundResidency.pending).toBe(0);
  } finally { add.mockRestore(); f.close(); }
});

it('bounds planned residency and releases its hooks and queued loads when disposed', async () => {
  const f = await appFixture(), { viewer } = f;
  try {
    await vi.waitFor(() => expect(viewer.staticBackgroundResidency.pending).toBe(0));
    // A separate owner with an explicit tiny budget may retain only complete
    // levels, never a partial overview that pretends to cover the whole map.
    const before = viewer.tileCache._freeOldRecordRoutine;
    const release = installStaticBackgroundResidency(viewer, { maxBytes: 512 * 1024 });
    await vi.waitFor(() => expect(viewer.staticBackgroundResidency.images).toBe(3));
    expect(viewer.staticBackgroundResidency.decodedBytes).toBeLessThanOrEqual(512 * 1024);
    expect(viewer.staticBackgroundResidency.reservedBytes).toBeLessThanOrEqual(512 * 1024);
    expect(viewer.staticBackgroundResidency.tiles).toBe(3);
    release();
    expect(viewer.tileCache._freeOldRecordRoutine).toBe(before);
    expect(viewer.staticBackgroundResidency).toBeUndefined();
  } finally { f.close(); }
});

it('does not strand overview work when OSD clears a capacity-limited download queue', async () => {
  const f = await appFixture({ hold: true, loaderLimit: 1 }), { viewer } = f;
  try {
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    expect(viewer.staticBackgroundResidency.decodedBytes).toBe(0);
    expect(viewer.staticBackgroundResidency.reservedBytes).toBeGreaterThan(0);
    // OSD clears queued jobs on each drawing update. Our extra overview work
    // stays outside that queue until the loader can actually start it.
    for (let i = 0; i < 4; i++) { draw(viewer); await Promise.resolve(); }
    f.complete();
    await vi.waitFor(() => {
      expect(viewer.staticBackgroundResidency.pending).toBe(0);
      expect(viewer.staticBackgroundResidency.readyTiles).toBe(21);
    });
  } finally { f.complete(); f.close(); }
});

it('drops pending overview work on map removal and ignores the old in-flight response', async () => {
  const f = await appFixture({ hold: true, loaderLimit: 1 }), { viewer } = f;
  const warning = vi.spyOn(OSD.console, 'warn').mockImplementation(() => {});
  try {
    await vi.waitFor(() => expect(f.requests).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 2));
    viewer.world.removeAll();
    expect(viewer.staticBackgroundResidency.pending).toBe(0);
    expect(viewer.staticBackgroundResidency.reservedBytes).toBe(0);
    f.complete();
    await vi.waitFor(() => expect(viewer.imageLoader.jobsInProgress).toBe(0));
    expect(f.requests).toHaveLength(1);
    expect(viewer.tileCache.getLoadedTilesFor(f.requests[0].tile.tiledImage)).toHaveLength(0);
    expect(viewer.staticBackgroundResidency.readyTiles).toBe(0);
  } finally { warning.mockRestore(); f.complete(); f.close(); }
});

it('keeps only the incoming sky at the current camera safe from eviction during a crowded swap', async () => {
  const tiles = Array.from({ length: 3 }, () => ({ loaded: true, beingDrawn: false }));
  const item = {
    source: { __seededSkyDetail: true, minLevel: 0, maxLevel: 17, getPixelRatio: () => ({ x: 1 }) },
    minPixelRatio: 0.5, savedCutOffLevel: 8, opacity: 0,
    tilesMatrix: { 16: [[tiles[0]], [tiles[1]]], 15: [[tiles[2]]] },
    getDrawArea: () => ({}), getBoundsNoRotate: () => ({ width: 1 }),
    _visitTiles: (_level: number, _area: unknown, visit: (x: number, y: number) => boolean) => visit(0, 0),
  };
  let count = 201;
  const cache = { _maxCacheItemCount: 200, numCachesLoaded: () => count,
    _freeOldRecordRoutine: () => tiles.map(t => t.beingDrawn) };
  const viewer = Object.assign(new OSD.EventSource(), {
    tileCache: cache, viewport: { deltaPixelsFromPointsNoRotate: () => ({ x: 0.25 }) },
    world: Object.assign(new OSD.EventSource(), { getItemCount: () => 1, getItemAt: () => item, getIndexOfItem: () => 0 }),
  });
  const dispose = installStaticBackgroundResidency(viewer);
  try {
    await Promise.resolve();
    expect(cache._freeOldRecordRoutine()).toEqual([true, false, false]);
    expect(tiles.every(t => !t.beingDrawn)).toBe(true);
    count = 200;
    expect(cache._freeOldRecordRoutine()).toEqual([false, false, false]);
    count = 201;
    item.opacity = 1;
    expect(cache._freeOldRecordRoutine()).toEqual([false, false, false]);
  } finally { dispose(); }
});

it('changes the sky across three capture worlds in one draw and preserves the foreground at native zoom', async () => {
  const f = await appFixture(), { viewer } = f;
  const bounds = new Map(f.sources.map(source => [source.tilesUrl,
    { x: +source.Image.TopLeft.X, width: +source.Image.Size.Width }]));
  const cleanup: (() => void)[] = [];
  const bitmap = (rect: MatteRect, color: string) => {
    const image = createCanvas(rect.width, rect.height), ctx = image.getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, rect.width, rect.height);
    // A 256-world-pixel opaque landmark through the middle of the silhouette.
    ctx.clearRect((-128 - rect.x) / rect.step, 0, 256 / rect.step, rect.height);
    return Object.assign(image, { close: vi.fn() }) as unknown as ImageBitmap;
  };
  const sample = (xs: number[]) => xs.map(x => {
    const { x: px, y: py } = viewer.viewport.pixelFromPoint(new OSD.Point(x, -12000), true);
    return [...viewer.drawer.context.getImageData(Math.floor(px), Math.floor(py), 1, 1).data];
  });
  const orange = [96, 112, 176, 255], green = [48, 144, 176, 255];
  const wide = [-40000, 0, 40000], close = [-350, 0, 350];
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let finishMask!: () => void, maskRequests = 0;
  const mask = new Promise<void>(resolve => { finishMask = resolve; });
  let pending = 0;
  try {
    const closeView = new OSD.Rect(-512, -12512, 1024, 1024);
    viewer.viewport.fitBounds(closeView, true);
    await vi.waitFor(() => { draw(viewer); expect(viewer.staticBackgroundResidency.cameraReady()).toBe(true); });
    viewer.viewport.fitBounds(new OSD.Rect(-53760, -65760, 107520, 107520), true);
    let firstReady = false;
    const removeFirst = attachSkyImage(viewer, bitmap(skyOverviewRect, '#300000'), bounds,
      async r => { maskRequests++; await mask; return bitmap(r, '#300000'); }, () => { firstReady = true; });
    cleanup.push(removeFirst);
    await vi.waitFor(() => {
      draw(viewer);
      expect(firstReady).toBe(true);
      expect(sample(wide)).toEqual([orange, color, orange]);
    });
    viewer.viewport.fitBounds(closeView, false);
    viewer.staticBackgroundResidency.prepareCamera();
    await vi.waitFor(() => expect(maskRequests).toBeGreaterThan(0));
    viewer.viewport.fitBounds(closeView, true);
    // The mountain pixels are cached, but their sky mask is still 1:64.
    expect(viewer.staticBackgroundResidency.cameraReady()).toBe(false);
    finishMask();
    await vi.waitFor(() => { draw(viewer); expect(viewer.staticBackgroundResidency.cameraReady()).toBe(true); });
    await vi.waitFor(() => { draw(viewer); expect(sample(close)).toEqual([orange, color, orange]); });
    const old = viewer.world.getItemAt(viewer.world.getItemCount() - 1);
    await vi.waitFor(() => { draw(viewer); expect(old.getFullyLoaded()).toBe(true); });

    let switched = false;
    cleanup.push(attachSkyImage(viewer, bitmap(skyOverviewRect, '#002000'), bounds, async r => {
      pending++; await held; return bitmap(r, '#002000');
    }, () => { switched = true; removeFirst(); }));
    await vi.waitFor(() => { draw(viewer); expect(pending).toBeGreaterThan(0); });
    expect(switched).toBe(false);
    expect(sample(close)).toEqual([orange, color, orange]);
    const frames: number[][][] = [];
    // Zoom out while the incoming native tiles are still in flight. Both
    // parallel worlds must switch along with the newly exposed middle tiles.
    viewer.viewport.fitBounds(new OSD.Rect(-53760, -65760, 107520, 107520), true);
    await vi.waitFor(() => {
      draw(viewer);
      frames.push(sample(wide));
      expect(switched).toBe(true);
      expect(frames.at(-1)).toEqual([green, color, green]);
    });
    for (const pixels of frames) {
      expect([orange, green]).toContainEqual(pixels[0]);
      expect(pixels).toEqual([pixels[0], color, pixels[0]]);
    }
    resume();
    // Returning to levels visited before the swap must never restore their
    // old sky, even for the first draw before new native tiles finish.
    for (const width of [1024, 8192, 32768, 1024, 107520]) {
      viewer.viewport.fitBounds(new OSD.Rect(-width / 2, -12000 - width / 2, width, width), true);
      draw(viewer);
      expect(sample([-width / 3, 0, width / 3])).toEqual([green, color, green]);
    }
  } finally { finishMask(); resume(); for (const remove of cleanup) remove(); f.close(); }
});
