import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { getTileData } from '../src/data_sources/tile_data';
import { painterFromArchive } from '../src/sky/art';
import { clearSeededSky, showSeededSky, skyStartTime } from '../src/sky/layer';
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

it('keeps the sky between the captures and terrain, starts work on demand and releases it on map change', async () => {
  const packed = gunzipSync(readFileSync(new URL('../src/sky/sky-mask-regular.bin', import.meta.url)));
  const guide = new masks.SkyGuide(Uint8Array.from(packed).buffer);
  vi.spyOn(masks, 'loadSkyGuide').mockResolvedValue(guide);
  const workers: { postMessage: ReturnType<typeof vi.fn>; terminate: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal('Worker', class { postMessage = vi.fn(); terminate = vi.fn(); constructor() { workers.push(this); } });
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('OpenSeadragon', { TileSource: class { tileExists() { return true; } destroy() {} } });
  const handlers = new Map<string, () => void>();
  const capture = { source: { tilesUrl: getTileData('dynamic-main-branch')[0].url.replace(/\.dzi$/, '_files/') } };
  const terrain = { source: { __bakedDzi: true } };
  const items: any[] = [capture, terrain];
  const viewer = { world: { getItemCount: () => items.length, getItemAt: (i: number) => items[i],
    getIndexOfItem: (item: any) => items.indexOf(item), addHandler: vi.fn(), removeHandler: vi.fn(),
    setItemIndex(item: any, index: number) { items.splice(items.indexOf(item), 1); items.splice(index, 0, item); },
    removeItem(item: any) { items.splice(items.indexOf(item), 1); item.source.destroy(); } },
    addHandler: (event: string, cb: () => void) => handlers.set(event, cb),
    removeHandler: (event: string) => handlers.delete(event),
    addTiledImage: vi.fn((opts: any) => {
      const item = { source: opts.tileSource }; items.splice(opts.index, 0, item); opts.success({ item });
    }) };
  showSeededSky(viewer, 'regular', 8, 0, instant, true);
  await Promise.resolve();
  const settings = viewer.addTiledImage.mock.calls[0][0], source = settings.tileSource;
  expect(settings).toMatchObject({ x: -17920, y: -31744, width: 36352, index: 1 });
  expect(items.map(i => i.source)).toEqual([capture.source, source, terrain.source]);
  expect(source.tileExists(16, 35, 58)).toBe(true);
  expect(source.tileExists(16, 35, 65)).toBe(false);
  expect(workers).toHaveLength(0);
  const job = { tile: { x: 35, y: 58, level: 16 }, fail: vi.fn() };
  source.downloadTileStart(job);
  expect(workers[0].postMessage).toHaveBeenLastCalledWith({ type: 'paint', id: 1,
    rect: { x: 0, y: -2048, width: 512, height: 512, step: 1 } });
  showSeededSky(viewer, 'regular', 8, 0, instant + 1000, true);
  expect(viewer.addTiledImage).toHaveBeenCalledTimes(1);
  handlers.get('map-change-start')!();
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(items).toEqual([capture, terrain]);
  expect(job.fail).toHaveBeenCalledOnce();
  clearSeededSky(viewer);
});
