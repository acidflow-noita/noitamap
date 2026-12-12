import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { getTileData } from '../src/data_sources/tile_data';
import { painterFromArchive } from '../src/sky/art';
import { clearSeededSky, primeSeededSky, setWeatherTerrain, showSeededSky, skyStartTime } from '../src/sky/layer';
import { paintSkyOverview, skyOverviewRect } from '../src/sky/overview';
import * as overview from '../src/sky/overview-layer';
import * as masks from '../src/sky/mask';
import { startingSky } from '../src/sky/start-state';
import type { GenerationResult } from '../src/telescope/telescope-adapter';

vi.mock('../src/light-mode', () => ({ isLightMode: () => false }));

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

function skyFixture() {
  const handlers = new Map<string, Function>();
  const viewer = { world: {}, addHandler: (event: string, fn: Function) => handlers.set(event, fn),
    removeHandler: (event: string) => handlers.delete(event) };
  const send = vi.fn(), terminate = vi.fn();
  let deliver!: (data: object) => void;
  vi.stubGlobal('Worker', class {
    postMessage = send; terminate = terminate; onmessage!: Function;
    constructor() { deliver = data => this.onmessage({ data }); }
  });
  vi.stubGlobal('OffscreenCanvas', class {});
  const mounted: { remove: ReturnType<typeof vi.fn>; paint?: Parameters<typeof overview.attachSkyImage>[3];
    present?: () => void }[] = [];
  const attach = vi.spyOn(overview, 'attachSkyImage').mockImplementation((_viewer, _image, _captures, paint, present) => {
    const remove = vi.fn();
    mounted.push({ remove, paint, present });
    return remove;
  });
  primeSeededSky(viewer);
  return { viewer, handlers, send, terminate, mounted, attach, deliver };
}

it('switches the whole sky only when ready and keeps the original three capture worlds resident', () => {
  const { viewer, send, deliver, mounted, attach, handlers, terminate } = skyFixture();
  primeSeededSky(viewer);
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'prime', mode: 'regular' });
  deliver({ background: {} });
  const captures = attach.mock.calls[0][2];
  expect([...captures.keys()]).toEqual(getTileData('dynamic-main-branch').map(e => e.url.replace(/\.dzi$/, '_files/')));
  expect([...handlers.keys()].sort()).toEqual(['before-destroy', 'map-change-start']);
  showSeededSky(viewer, 1, 0, instant);
  showSeededSky(viewer, 1, 0, instant + 1);
  expect(send).toHaveBeenCalledTimes(2);
  deliver({ selection: 1, overview: {} });
  mounted[1].present!();
  showSeededSky(viewer, 630330, 0, instant);
  deliver({ selection: 2, overview: {} });
  expect(mounted[1].remove).not.toHaveBeenCalled();
  mounted[2].present!();
  expect(mounted[1].remove).toHaveBeenCalledOnce();
  expect(mounted[0].remove).not.toHaveBeenCalled();
  expect(terminate).not.toHaveBeenCalled();
  handlers.get('map-change-start')!();
  clearSeededSky(viewer);
  expect(terminate).toHaveBeenCalledOnce();
  expect(mounted.every(m => m.remove.mock.calls.length === 1)).toBe(true);
  expect(handlers.size).toBe(0);
});

it('discards a superseded panorama, mask job, and weather frame before they reach the map', async () => {
  const { viewer, send, deliver, mounted } = skyFixture();
  const rect = { x: 512, y: -512, width: 512, height: 512, step: 1 };
  showSeededSky(viewer, 1, 0, instant);
  deliver({ selection: 1, overview: {} });
  mounted[0].present!();
  showSeededSky(viewer, 2, 0, instant);
  deliver({ selection: 2, overview: {} });
  const waiting = mounted[1].paint!(rect);
  expect(send).toHaveBeenLastCalledWith({ type: 'paint', selection: 2, id: 1, rect });
  showSeededSky(viewer, 3, 0, instant);
  // Zooming can request a previously unseen level of the currently displayed
  // first seed while the third seed prepares its own panorama.
  const outgoing = mounted[0].paint!(rect);
  expect(send).toHaveBeenLastCalledWith({ type: 'paint', selection: 1, id: 2, rect });
  const zoomTile = { close: vi.fn() };
  deliver({ selection: 1, id: 2, bitmap: zoomTile });
  expect(await outgoing).toBe(zoomTile);
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(mounted[1].remove).toHaveBeenCalledOnce();
  const old = { close: vi.fn() }, late = { close: vi.fn() }, rain = { close: vi.fn() };
  deliver({ selection: 2, overview: old });
  deliver({ selection: 2, id: 1, bitmap: late });
  deliver({ selection: 2, weather: 'frame', bitmap: rain });
  expect([old, late, rain].every(image => image.close.mock.calls.length === 1)).toBe(true);
  mounted[1].present!();
  expect(mounted[0].remove).not.toHaveBeenCalled();
  deliver({ selection: 3, overview: {} });
  const detail = mounted[2].paint!(rect);
  const current = { close: vi.fn() };
  deliver({ selection: 3, id: 3, bitmap: current });
  expect(await detail).toBe(current);
  mounted[2].present!();
  expect(mounted[0].remove).toHaveBeenCalledOnce();
  const failed = mounted[2].paint!(rect);
  deliver({ selection: 3, id: 4, error: 'Silhouette temporarily unavailable' });
  await expect(failed).rejects.toThrow('Silhouette temporarily unavailable');
  clearSeededSky(viewer);
});

it('uses live UTC for a baked Daily and refreshes only changed weather across hours and hidden tabs', () => {
  vi.useFakeTimers();
  const utc = (h: number) => Date.UTC(2026, 11, 12, h);
  const bake = 1797033790945, seed = 674809122;
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const win = new EventTarget();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  vi.setSystemTime(utc(8) - 1);
  const { viewer, send, deliver } = skyFixture();
  const starts = () => send.mock.calls.map(([message]) => message).filter(m => m.type === 'start');
  const weather = () => starts().map(({ setup }) => {
    expect(setup).toMatchObject({ seed, ngPlus: 0, startedAt: bake });
    return startingSky(seed, 0, new Date(bake), true, undefined, new Date(setup.weatherAt)).type;
  });
  try {
    showSeededSky(viewer, seed, 0, bake, 'baked-clear.webp');
    expect(starts()[0].overviewUrl).toBe('baked-clear.webp');
    vi.advanceTimersByTime(1);
    expect(weather()).toEqual(['clear', 'snow']);
    expect(starts()[1].overviewUrl).toBeUndefined();
    const stale = { close: vi.fn() };
    deliver({ selection: 1, overview: stale });
    expect(stale.close).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(2 * 3600000);
    expect(weather()).toEqual(['clear', 'snow', 'clear']);
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(8 * 3600000);
    expect(starts()).toHaveLength(3);
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    win.dispatchEvent(new Event('pageshow'));
    expect(weather()).toEqual(['clear', 'snow', 'clear', 'snow']);
    clearSeededSky(viewer);
    expect(vi.getTimerCount()).toBe(0);
    vi.setSystemTime(utc(19));
    win.dispatchEvent(new Event('pageshow'));
    expect(starts()).toHaveLength(4);
  } finally { clearSeededSky(viewer); vi.useRealTimers(); }
});

it('rejects a clear baked fallback in a snowy hour and preserves an explicit local preview time', () => {
  vi.useFakeTimers();
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal('window', new EventTarget());
  vi.setSystemTime(Date.UTC(2026, 11, 12, 8, 30));
  const { viewer, send } = skyFixture();
  try {
    showSeededSky(viewer, 674809122, 0, 1797033790945, 'baked-clear.webp');
    const first = send.mock.calls.at(-1)![0];
    expect(first.overviewUrl).toBeUndefined();
    expect(first.setup.weatherAt).toBe(Date.now());
    vi.stubGlobal('location', { hostname: '127.0.0.1', search: '?weatherAt=2026-12-12T03:00Z' });
    showSeededSky(viewer, 674809122, 0, 1797033790945, 'baked-clear.webp');
    expect(send.mock.calls.at(-1)![0].setup.weatherAt).toBe(Date.UTC(2026, 11, 12, 3));
    expect(vi.getTimerCount()).toBe(0);
    const calls = send.mock.calls.length;
    vi.advanceTimersByTime(10 * 3600000);
    window.dispatchEvent(new Event('pageshow'));
    expect(send).toHaveBeenCalledTimes(calls);
  } finally { clearSeededSky(viewer); vi.useRealTimers(); }
});

it.each([
  [16, Date.UTC(2026, 11, 1), 'clear', 'snow'],
  [3, Date.UTC(2027, 2, 1), 'snow', 'clear'],
] as const)('updates seed %i at the UTC winter boundary without changing the baked calendar', (seed, boundary, before, after) => {
  vi.useFakeTimers();
  vi.stubGlobal('document', Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal('window', new EventTarget());
  vi.setSystemTime(boundary - 1);
  const { viewer, send } = skyFixture();
  try {
    showSeededSky(viewer, seed, 0, boundary - 1);
    vi.advanceTimersByTime(1);
    const starts = send.mock.calls.map(([m]) => m).filter(m => m.type === 'start');
    expect(starts.map(({ setup }) => {
      expect(setup.startedAt).toBe(boundary - 1);
      return startingSky(seed, 0, new Date(setup.startedAt), true, undefined, new Date(setup.weatherAt)).type;
    })).toEqual([before, after]);
  } finally { clearSeededSky(viewer); vi.useRealTimers(); }
});

it('excludes time hidden before the first finite rain layer attaches', async () => {
  const weather = await import('../src/sky/weather-layer');
  const activeAges: number[] = [];
  vi.spyOn(weather, 'attachWeather').mockImplementation((_viewer, _worker, _seed, _settings, _terrain, selected) => {
    activeAges.push(performance.now() - selected);
    return { receive: vi.fn(), dispose: vi.fn() };
  });
  vi.useFakeTimers();
  vi.setSystemTime(instant);
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', new EventTarget());
  vi.stubGlobal('requestIdleCallback', (run: () => void) => run());
  const { viewer, deliver, mounted } = skyFixture();
  const seed = 63, rain = startingSky(seed, 0, new Date(instant)).precipitation;
  try {
    expect(rain).toMatchObject({ type: 'rain', duration: 14400 });
    showSeededSky(viewer, seed, 0, instant);
    deliver({ selection: 1, ready: true, rain });
    deliver({ selection: 1, overview: {} });
    mounted[0].present!();
    vi.advanceTimersByTime(10_000);
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    // The terrain finishes in the background after the four-minute rain
    // duration. The visitor has seen only ten seconds of this run.
    vi.advanceTimersByTime(300_000);
    setWeatherTerrain(viewer, {
      seed, ngPlus: 0, worldSize: 70, biomeData: { pixels: new Uint32Array(70 * 48) },
    } as GenerationResult);
    await vi.dynamicImportSettled();
    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    await vi.dynamicImportSettled();
    expect(activeAges).toEqual([10_000]);
  } finally { clearSeededSky(viewer); vi.useRealTimers(); }
});
