import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { afterEach, expect, it, vi } from 'vitest';
import { getTileData } from '../src/data_sources/tile_data';
import { painterFromArchive } from '../src/sky/art';
import { clearSeededSky, showSeededSky, skyStartTime } from '../src/sky/layer';
import { UPPER_MOON_MASK_URL } from '../src/portals/suns/moon-patches';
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

it('paints the original capture with its DZI overlap and releases pending work on map change', async () => {
  const tileSize = 512;
  const entry = getTileData('dynamic-main-branch')[0], image = JSON.parse(entry.dziContent).Image;
  const capture = { source: { tilesUrl: entry.url.replace(/\.dzi$/, '_files/'),
    getTileWidth: () => tileSize, getTileHeight: () => tileSize, tileOverlap: +image.Overlap, maxLevel: 16,
    getTileBounds: () => ({ width: 516, height: 516 }) }, requestInvalidate: vi.fn() };
  const terrain = { source: { tilesUrl: 'generated' }, requestInvalidate: vi.fn() };
  const upperMoon = { source: { url: UPPER_MOON_MASK_URL }, requestInvalidate: vi.fn() };
  const handlers = new Map();
  const viewer = { world: { getItemCount: () => 3, getItemAt: (i: number) => [capture, terrain, upperMoon][i] },
    addHandler: (name: string, f: Function) => handlers.set(name, f),
    removeHandler: (name: string) => handlers.delete(name) };
  const postMessage = vi.fn(), terminate = vi.fn();
  let deliver!: (data: object) => void;
  vi.stubGlobal('Worker', class {
    postMessage = postMessage; terminate = terminate; onmessage!: Function;
    constructor() { deliver = data => this.onmessage({ data }); }
  });
  vi.stubGlobal('OffscreenCanvas', class {});
  showSeededSky(viewer, 8, 0, instant);
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'start', setup: { seed: 8, ngPlus: 0, startedAt: instant } });
  deliver({ ready: true });
  expect(capture.requestInvalidate).toHaveBeenCalledOnce();
  expect(terrain.requestInvalidate).not.toHaveBeenCalled();
  expect(upperMoon.requestInvalidate).toHaveBeenCalledOnce();
  const ctx = { save: vi.fn(), restore: vi.fn(), drawImage: vi.fn(), globalCompositeOperation: '' };
  const event = { tile: { level: 15, x: 3, y: 2 }, tiledImage: capture, outdated: () => false, getData: vi.fn().mockResolvedValue(ctx) };
  const frame = handlers.get('tile-invalidated')(event);
  expect(postMessage).toHaveBeenLastCalledWith({ type: 'paint', id: 1,
    rect: { x: +image.TopLeft.X + (3 * tileSize - +image.Overlap) * 2,
      y: +image.TopLeft.Y + (2 * tileSize - +image.Overlap) * 2, width: 516, height: 516, step: 2 } });
  const bitmap = { close: vi.fn() };
  deliver({ id: 1, bitmap }); await frame;
  expect(ctx.drawImage).toHaveBeenCalledWith(bitmap, 0, 0);
  expect(ctx.globalCompositeOperation).toBe('lighter');
  expect(bitmap.close).toHaveBeenCalledOnce();
  const moon = await loadImage(readFileSync('src/portals/assets/backgrounds/upper-moon-mask.png'));
  const patch = createCanvas(moon.width, moon.height);
  const patchContext = patch.getContext('2d');
  patchContext.drawImage(moon, 0, 0);
  const moonFrame = handlers.get('tile-invalidated')({ ...event, tiledImage: upperMoon, getData: async () => patchContext });
  expect(postMessage).toHaveBeenLastCalledWith({ type: 'moon', id: 2,
    rect: { x: 0, y: -26112, width: 512, height: 512, step: 1 } });
  const sky = Object.assign(createCanvas(moon.width, moon.height), { close: vi.fn() });
  const skyContext = sky.getContext('2d');
  skyContext.fillStyle = '#b89170';
  skyContext.fillRect(0, 0, sky.width, sky.height);
  deliver({ id: 2, bitmap: sky }); await moonFrame;

  // OSD scales the baked Moon and the replacement independently at fractional zoom.
  const screen = createCanvas(260, 260).getContext('2d');
  screen.fillStyle = skyContext.fillStyle;
  screen.fillRect(0, 0, 260, 260);
  screen.drawImage(sky, 1.25, 1.25, 257.5, 257.5);
  const openSky = Buffer.from(screen.getImageData(0, 0, 260, 260).data);
  screen.fillRect(0, 0, 260, 260);
  screen.drawImage(moon, 1.25, 1.25, 257.5, 257.5);
  expect(Buffer.from(screen.getImageData(0, 0, 260, 260).data).equals(openSky)).toBe(false);
  screen.drawImage(patch, 1.25, 1.25, 257.5, 257.5);
  expect(Buffer.from(screen.getImageData(0, 0, 260, 260).data).equals(openSky)).toBe(true);
  expect(sky.close).toHaveBeenCalledOnce();
  const queued = handlers.get('tile-invalidated')(event);
  clearSeededSky(viewer); await queued;
  expect(terminate).toHaveBeenCalledOnce();
  expect(handlers.size).toBe(0);
  expect(capture.requestInvalidate).toHaveBeenCalledTimes(2);
});
