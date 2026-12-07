import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { getTileData } from '../src/data_sources/tile_data';
import { painterFromArchive } from '../src/sky/art';
import { clearSeededSky, primeSeededSky, showSeededSky, skyStartTime } from '../src/sky/layer';
import { paintSkyOverview, skyOverviewRect } from '../src/sky/overview';
import * as overview from '../src/sky/overview-layer';
import * as masks from '../src/sky/mask';
import { startingSky } from '../src/sky/start-state';

const instant = Date.UTC(2026, 11, 1, 18);
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('retains a baked UTC winter roll and uses selection time for a live seed or an undated bake', () => {
  expect(skyStartTime({ skyStartedAt: instant }, undefined, 0)).toBe(instant);
  expect(skyStartTime({ calendar: { year: 2026, month: 12, day: 1, hour: 18 } }, undefined, 0)).toBe(instant);
  expect(skyStartTime({ calendar: { month: 12, day: 1 } }, new Date(instant).toISOString(), 0)).toBe(instant);
  expect(skyStartTime(null, '786433191', instant)).toBe(instant);
});

it('renders the shipped panorama consistently across tile edges, leaving masked pixels transparent', async () => {
  const bytes = readFileSync(new URL('../src/sky/sky-art.bin', import.meta.url));
  const paint = await painterFromArchive(Uint8Array.from(bytes).buffer, startingSky(786433191, 0, new Date(instant)));
  const rect = { x: -129, y: -240, width: 400, height: 242, step: 1 };
  const mask = new Uint8Array(rect.width * rect.height).fill(255);
  mask.fill(0, 0, 120);
  for (const camera of [undefined, { x: 71, y: -119 }]) {
    const full = paint(rect, mask, camera);
    expect(full.subarray(0, 480).some(Boolean)).toBe(false);
    const right = paint({ ...rect, x: rect.x + 200, width: 200 }, new Uint8Array(200 * rect.height).fill(255), camera);
    for (let y = 0; y < rect.height; y++)
      expect(Buffer.from(right.buffer, y * 800, 800).equals(Buffer.from(full.buffer, y * 1600 + 800, 800))).toBe(true);
    expect(new Set(new Uint32Array(right.buffer)).size).toBeGreaterThan(35);
  }
});

it('keeps native parallax when comparing two ordinary gameplay views of the shore', async () => {
  const bytes = readFileSync(new URL('../src/sky/sky-art.bin', import.meta.url));
  const paint = await painterFromArchive(Uint8Array.from(bytes).buffer,
    startingSky(786433191, 0, new Date('2026-12-01T12:00:00Z')));
  const crop = { x: -12432, y: -324, width: 64, height: 32, step: 1 };
  const mask = new Uint8Array(crop.width * crop.height).fill(255);
  const frame = (y: number) => new Uint32Array(paint(crop, mask, { x: -12400, y }).buffer);
  const upper = frame(-364), lower = frame(-253);
  expect(upper.filter((pixel, i) => pixel !== lower[i]).length).toBeGreaterThan(mask.length / 2);
});

it('uses the camera biome for a settled frame and keeps the starting panorama continuous across temples', async () => {
  const bytes = Uint8Array.from(readFileSync(new URL('../src/sky/sky-art.bin', import.meta.url))).buffer;
  const packed = gunzipSync(readFileSync(new URL('../src/sky/sky-mask-regular.bin', import.meta.url)));
  const guide = new masks.SkyGuide(Uint8Array.from(packed).buffer);
  const state = { ...startingSky(786433191, 0, new Date(instant)), noGradient: true, clouds: 0, fog: 0 };
  const regular = await painterFromArchive(bytes, state);
  const observed = await painterFromArchive(bytes, state, guide.templeRegions);
  const temple = guide.templeRegions.find(r => r.name === 'barren' && r.x < 0 && r.x > -20000)!;
  const camera = { x: temple.x + 10, y: temple.y + 100 };
  const rect = { x: temple.x - 10, y: camera.y - 60, width: 64, height: 64, step: 1 };
  const mask = new Uint8Array(rect.width * rect.height).fill(255);
  expect(Buffer.from(observed(rect, mask))).toEqual(Buffer.from(regular(rect, mask)));
  const sourceTargets = { gradientAlpha: 1, sunsetAlpha: 1, clouds: 0.25, fog: 0.25 };
  const inside = Buffer.from(observed(rect, mask, camera));
  expect(inside.equals(Buffer.from(regular(rect, mask, camera, sourceTargets)))).toBe(true);
  expect(inside.equals(Buffer.from(regular(rect, mask, camera)))).toBe(false);
});

it('preserves captured landmarks and blends partial coverage into the first view', () => {
  const capture = new Uint8Array(skyOverviewRect.width * skyOverviewRect.height * 4);
  capture.set([96, 64, 127, 0, 0, 0, 0, 255, 20, 30, 40, 128]);
  const pixels = paintSkyOverview(capture, (rect, alpha) => {
    expect(rect).toBe(skyOverviewRect);
    expect([...alpha.slice(0, 3)]).toEqual([0, 255, 128]);
    const out = new Uint8ClampedArray(capture.length);
    for (let i = 0; i < 3; i++) out.set([100, 90, 80, alpha[i]], i * 4);
    return out;
  });
  expect([...pixels.slice(0, 12)]).toEqual([96, 64, 127, 255, 100, 90, 80, 255, 70, 75, 80, 255]);
});

it('holds incoming sky tiles until the whole overview is ready and releases work on map change', async () => {
  const tileSize = 512;
  const entry = getTileData('dynamic-main-branch')[0], image = JSON.parse(entry.dziContent).Image;
  const capture = { source: { tilesUrl: entry.url.replace(/\.dzi$/, '_files/'),
    getTileWidth: () => tileSize, getTileHeight: () => tileSize, tileOverlap: +image.Overlap, maxLevel: 16,
    getTileBounds: () => ({ width: 516, height: 516 }) }, requestInvalidate: vi.fn() };
  const terrain = { source: { tilesUrl: 'generated' }, requestInvalidate: vi.fn() };
  const handlers = new Map();
  const viewer = { world: { getItemCount: () => 2, getItemAt: (i: number) => [capture, terrain][i] },
    addHandler: (name: string, f: Function) => handlers.set(name, f),
    removeHandler: (name: string) => handlers.delete(name) };
  const postMessage = vi.fn(), terminate = vi.fn();
  let deliver!: (data: object) => void;
  vi.stubGlobal('Worker', class {
    postMessage = postMessage; terminate = terminate; onmessage!: Function;
    constructor() { deliver = data => this.onmessage({ data }); }
  });
  vi.stubGlobal('OffscreenCanvas', class {});
  let overviewLoaded!: (draw?: overview.DrawSkyOverview) => void;
  const removeOverview = vi.fn();
  vi.spyOn(overview, 'attachSkyOverview').mockImplementation((_v, _bitmap, _captures, loaded) => {
    overviewLoaded = loaded;
    return removeOverview;
  });
  primeSeededSky(viewer);
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: "prime", mode: "regular" });
  postMessage.mockClear();
  const ctx = { save: vi.fn(), restore: vi.fn(), drawImage: vi.fn(), globalCompositeOperation: '' };
  const event = { tile: { level: 15, x: 3, y: 2 }, tiledImage: capture, outdated: () => false, getData: vi.fn().mockResolvedValue(ctx) };
  const frame = handlers.get('tile-invalidated')(event);
  await handlers.get('tile-invalidated')({ ...event, tile: { ...event.tile, y: 40 } });
  expect(postMessage).not.toHaveBeenCalled();
  showSeededSky(viewer, 8, 0, instant);
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'start', setup: { seed: 8, ngPlus: 0, startedAt: instant } });
  deliver({ ready: true });
  deliver({ overview: {} });
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(event.getData).not.toHaveBeenCalled();
  expect(capture.requestInvalidate).toHaveBeenCalledOnce();
  expect(terrain.requestInvalidate).not.toHaveBeenCalled();
  const drawOverview = vi.fn();
  overviewLoaded(drawOverview);
  expect(postMessage).toHaveBeenLastCalledWith({ type: 'paint', id: 1,
    rect: { x: +image.TopLeft.X + (3 * tileSize - +image.Overlap) * 2,
      y: +image.TopLeft.Y + (2 * tileSize - +image.Overlap) * 2, width: 516, height: 516, step: 2 } });
  const bitmap = { close: vi.fn() };
  deliver({ id: 1, bitmap }); await frame;
  expect(ctx.drawImage).toHaveBeenCalledWith(bitmap, 0, 0);
  expect(ctx.globalCompositeOperation).toBe('lighter');
  expect(bitmap.close).toHaveBeenCalledOnce();
  const coarse = { ...event, tile: { level: 10, x: 0, y: 0 } };
  const paints = postMessage.mock.calls.length;
  await handlers.get('tile-invalidated')(coarse);
  expect(drawOverview).toHaveBeenCalledWith(ctx, expect.objectContaining({ step: skyOverviewRect.step }));
  expect(postMessage).toHaveBeenCalledTimes(paints);
  const queued = handlers.get('tile-invalidated')(event);
  clearSeededSky(viewer); await queued;
  expect(terminate).toHaveBeenCalledOnce();
  expect(removeOverview).toHaveBeenCalledOnce();
  expect(handlers.size).toBe(0);
  expect(capture.requestInvalidate).toHaveBeenCalledTimes(2);
});

it('switches resident sky tiles and the overview together, even if another seed interrupts a switch', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(instant);
  const stamps: number[] = [];
  const handlers = new Map<string, Function>();
  const finished: string[] = [];
  const frames: Promise<void>[] = [];
  const ctx = { save() {}, restore() {}, drawImage() {} };
  let selection = '';
  const cachedTile = (y: number) => ({ level: 16, x: 0, y, loaded: true, processing: false, unload: vi.fn() });
  const visibleTile = cachedTile(0), hiddenTile = cachedTile(2), undergroundTile = cachedTile(180);
  const inProgressTile = { ...cachedTile(4), processing: true };
  const captures = getTileData('dynamic-main-branch').map((entry, i) => {
    const item = {
      lastDrawn: [{ tile: visibleTile }],
      viewer: { tileCache: { getLoadedTilesFor: () => i ? [] : [visibleTile, hiddenTile, undergroundTile, inProgressTile] } },
      source: { tilesUrl: entry.url.replace(/\.dzi$/, '_files/'), maxLevel: 16, tileOverlap: 0,
        getTileWidth: () => 256, getTileHeight: () => 256, getTileBounds: () => ({ width: 256, height: 256 }) },
      requestInvalidate(_restore?: boolean, _viewportOnly?: boolean, stamp?: number) {
        if (!i && stamp !== undefined) stamps.push(stamp);
        const handler = handlers.get('tile-invalidated');
        const name = selection + i;
        if (handler) frames.push(handler({ tiledImage: item, tile: visibleTile,
          outdated: () => false, getData: async () => ctx }).then(() => finished.push(name)));
      },
    };
    return item;
  });
  expect(captures).toHaveLength(3);
  const viewer = { world: { getItemCount: () => captures.length, getItemAt: (i: number) => captures[i] },
    addHandler: (name: string, handler: Function) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name) };
  const mounts: ReturnType<typeof vi.fn>[] = [];
  vi.spyOn(overview, 'attachSkyOverview').mockImplementation((_v, _bmp, _captures, ready) => {
    const remove = vi.fn();
    mounts.push(remove);
    ready();
    return remove;
  });
  let deliver!: (data: object) => void;
  vi.stubGlobal('Worker', class {
    onmessage!: Function; postMessage() {} terminate() {}
    constructor() { deliver = data => this.onmessage({ data }); }
  });
  vi.stubGlobal('OffscreenCanvas', class {});
  function select(name: string, seed: number) {
    selection = name;
    showSeededSky(viewer, seed, 0, instant);
    deliver({ ready: true });
    deliver({ overview: {} });
  }
  function paint(id: number) { deliver({ id, bitmap: { close() {} } }); }
  select('today', 1);
  paint(1); paint(2); paint(3);
  await Promise.all(frames);

  select('yesterday', 2);
  for (const tile of [visibleTile, hiddenTile, undergroundTile, inProgressTile]) expect(tile.unload).not.toHaveBeenCalled();
  const loading = handlers.get('tile-loaded')!;
  // OSD can finish the first download while a newer invalidation is pending.
  // Its load handler must wait for the new pixels before admitting this tile.
  const currentPaint = Promise.all(frames.slice(3, 6));
  expect(loading({ tiledImage: captures[0], tile: { processing: 2, processingPromise: currentPaint } })).toBe(currentPaint);
  expect(loading({ tiledImage: captures[0], tile: { processing: false } })).toBeUndefined();
  expect(stamps).toEqual([instant, instant + 1]);
  // A fresh download while panning must wait for the old tiles, but it must
  // not delay the swap when its own paint is still in progress.
  selection = 'incoming';
  captures[0].requestInvalidate();
  paint(1); paint(2);
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  expect(finished).toEqual(['today0', 'today1', 'today2']);
  expect(mounts[0]).not.toHaveBeenCalled();
  paint(3);
  await Promise.all(frames.slice(3, 6));
  expect(finished.slice(3)).toEqual(['yesterday0', 'yesterday1', 'yesterday2']);
  expect(mounts[0]).toHaveBeenCalledOnce();
  paint(4);
  await frames[6];

  select('interrupted', 3);
  paint(1);
  const obsoleteWorker = deliver;
  select('latest', 4);
  expect(mounts[1]).not.toHaveBeenCalled();
  expect(mounts[2]).toHaveBeenCalledOnce();
  const late = { close: vi.fn() };
  obsoleteWorker({ overview: late });
  expect(late.close).toHaveBeenCalledOnce();
  paint(1); paint(2); paint(3);
  await Promise.all(frames);
  expect(mounts[1]).toHaveBeenCalledOnce();
  expect(mounts[3]).not.toHaveBeenCalled();
  clearSeededSky(viewer);
  expect(mounts[3]).toHaveBeenCalledOnce();
});

it('keeps the sharp capture when a sky detail fails and retries just that tile', async () => {
  vi.useFakeTimers();
  const entry = getTileData('dynamic-main-branch')[0];
  const item = { source: { tilesUrl: entry.url.replace(/\.dzi$/, '_files/'), maxLevel: 16, tileOverlap: 0,
    getTileWidth: () => 256, getTileHeight: () => 256, getTileBounds: () => ({ width: 256, height: 256 }) },
    requestInvalidate: vi.fn() };
  const sharpCapture = { canvas: {} };
  const previous = { getDataAs: vi.fn(async () => sharpCapture) }, original = {};
  const tile = { loaded: true, level: 16, x: 0, y: 1, originalCacheKey: 'original',
    getCache: (key?: string) => key === 'original' ? original : previous };
  const ctx = { save() {}, restore() {}, drawImage: vi.fn() };
  const event = { tile, tiledImage: item, outdated: () => false, getData: vi.fn(async () => ctx), setData: vi.fn() };
  const handlers = new Map<string, Function>();
  const apply = () => handlers.get('tile-invalidated')!(event);
  const retry = vi.fn(apply);
  const viewer = { world: { getItemCount: () => 1, getItemAt: () => item, requestTileInvalidateEvent: retry },
    addHandler: (name: string, fn: Function) => handlers.set(name, fn),
    removeHandler: (name: string) => handlers.delete(name) };
  let deliver!: (data: object) => void;
  const send = vi.fn(), drawOverview = vi.fn();
  vi.stubGlobal('Worker', class {
    onmessage!: Function; postMessage = send; terminate() {}
    constructor() { deliver = data => this.onmessage({ data }); }
  });
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.spyOn(overview, 'attachSkyOverview').mockImplementation((_viewer, _image, _regions, ready) => {
    ready(drawOverview); return vi.fn();
  });
  try {
    showSeededSky(viewer, 420807399, 0, instant);
    deliver({ ready: true }); deliver({ overview: {} });
    const first = apply();
    deliver({ id: 1, error: 'Silhouette download interrupted' });
    await first;
    const rect = send.mock.calls.at(-1)![0].rect;
    expect(previous.getDataAs).toHaveBeenCalledWith('context2d', true);
    expect(event.setData).toHaveBeenCalledWith(sharpCapture, 'context2d');
    expect(drawOverview).not.toHaveBeenCalled();
    const noSky = handlers.get('tile-invalidated')!({ ...event, tile: { ...tile, x: 1 } });
    deliver({ id: 2 });
    await noSky;
    expect(event.getData).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(retry).toHaveBeenCalledWith([tile], expect.any(Number), true);
    expect(send).toHaveBeenLastCalledWith({ type: 'paint', id: 3, rect });
    const bitmap = { close: vi.fn() };
    deliver({ id: 3, bitmap });
    await retry.mock.results[0].value;
    expect(ctx.drawImage).toHaveBeenCalledWith(bitmap, 0, 0);
    await vi.advanceTimersByTimeAsync(60000);
    expect(retry).toHaveBeenCalledTimes(1);
  } finally {
    clearSeededSky(viewer);
    vi.useRealTimers();
  }
});
