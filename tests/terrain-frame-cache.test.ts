import { expect, it, vi } from 'vitest';
import { TerrainFrameCache } from '../src/telescope/terrain-frame-cache';

const frame = (x: number, scale = 1) => ({ x, y: 0, scale, width: 4 * scale, height: 4 * scale, pixelWidth: 4, pixelHeight: 4 });

it('allows a camera without a texture to keep the same order and budget as a rendered frame', () => {
  const release = vi.fn(), cache = new TerrainFrameCache(8192, release, 32);
  const a = frame(0), b = frame(1), c = frame(2);
  const first = {} as WebGLTexture, last = {} as WebGLTexture;
  cache.reserve(a)!.texture = first;
  cache.reserve(b);
  expect(cache.get(b)?.texture).toBeUndefined();
  const area = { x: 2, y: 1, width: 1, height: 1 };
  expect(cache.covering(area, 1)).toBe(b);
  expect(cache.reserve(a)?.texture).toBe(first);
  expect(cache.covering(area, 1)).toBe(a);
  cache.reserve(c)!.texture = last;
  expect(cache.get(b)).toBeUndefined();
  expect(release).not.toHaveBeenCalled();
  cache.reserve(b);
  expect(release).toHaveBeenCalledExactlyOnceWith(first);
  cache.clear();
  cache.clear();
  expect(release).toHaveBeenCalledTimes(2);
  expect(release).toHaveBeenLastCalledWith(last);
  expect(cache.covering(area, 1)).toBeUndefined();
});

it('ignores padding and oversized frames and still selects the closest acceptable scale', () => {
  const cache = new TerrainFrameCache(8192, vi.fn(), 32);
  const crisp = frame(0), wide = frame(0, 2);
  cache.reserve(wide);
  cache.reserve(crisp);
  expect(cache.reserve({ ...frame(0), temporaryView: true })).toBeUndefined();
  expect(cache.reserve({ ...frame(0), pixelHeight: 9 })).toBeUndefined();
  expect(cache.covering(crisp, 2)).toBe(wide);
  expect(cache.covering(crisp, 1)).toBe(crisp);
  expect(cache.covering(wide, 1)).toBeUndefined();
});

it('limits reusable touch textures without shrinking the requested camera', () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: true }) });
  vi.stubGlobal('navigator', { maxTouchPoints: 5 });
  try {
    const release = vi.fn(), cache = new TerrainFrameCache(8192, release);
    const phone = { ...frame(0), width: 1170, height: 2340, pixelWidth: 1170, pixelHeight: 2340 };
    expect(cache.budget * 4).toBe(16 * 1024 * 1024);
    const first = {} as WebGLTexture;
    cache.reserve(phone)!.texture = first;
    cache.reserve({ ...phone, scale: 2, width: 2340, height: 4680 });
    expect(release).toHaveBeenCalledExactlyOnceWith(first);
    expect(cache.reserve({ ...phone, width: 2340, pixelWidth: 2340 })).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});
