import { expect, it, vi } from 'vitest';
import { createCanvas, ImageData } from '@napi-rs/canvas';
import { createPhysicsTileRepair } from '../src/telescope/legacy-physics-tiles';
import { legacyScaleShapes } from '../src/telescope/scale-stones';
import { reduce2 } from '../build_scripts/terrain-pyramid.mjs';

type Rect = { x: number; y: number; w: number; h: number };
type Pixels = { width: number; height: number; data: Uint8Array | Uint8ClampedArray };

function crop(image: Pixels, area: Rect) {
  const data = new Uint8ClampedArray(area.w * area.h * 4);
  for (let y = 0; y < area.h; y++) for (let x = 0; x < area.w; x++) {
    const sx = x + area.x, sy = y + area.y;
    if (sx < 0 || sx >= image.width || sy < 0 || sy >= image.height) continue;
    const i = (sy * image.width + sx) * 4;
    data.set(image.data.subarray(i, i + 4), (y * area.w + x) * 4);
  }
  return { ...area, data };
}

function pyramid(leaf: Pixels) {
  const levels = [leaf];
  while (levels[0].width > 1 || levels[0].height > 1) {
    const { data, width, height } = levels[0];
    levels.unshift(reduce2(data, width, height));
  }
  return levels;
}

function raster(area: ReturnType<typeof crop>) {
  const ctx = createCanvas(area.w, area.h).getContext('2d');
  ctx.putImageData(new ImageData(area.data, area.w, area.h), 0, 0);
  return ctx;
}

it('rebuilds both sides of DZI overlaps and mixed parent texels without erasing adjacent art', async () => {
  const w = 139, h = 75, at = { x: 12996, y: -29, width: w };
  const data = new Uint8ClampedArray(w * h * 4);
  // Identifiable, partly translucent terrain immediately touches the stair-step edge.
  for (let i = 0; i < w * h; i++) data.set([17 + i % 121, 129, 229 - i % 103, [0, 97, 255][i % 3]], i * 4);
  const before = data.slice(), clean = data.slice();
  for (const shape of legacyScaleShapes) {
    for (let row = 0; row < shape.left.length; row++) for (let x = shape.left[row]; x < shape.right[row]; x++) {
      const i = ((shape.y - at.y + row) * w + shape.x - at.x + x) * 4;
      before.set([255, 32 + row, x, 255], i);
      clean.fill(0, i, i + 4);
    }
  }
  const archived = pyramid({ width: w, height: h, data: before }), fresh = pyramid({ width: w, height: h, data: clean });
  const maxLevel = archived.length - 1, tileSize = 32, overlap = 2;
  const source = { dimensions: { x: w, y: h }, maxLevel, getLevelScale: (l: number) => 2 ** (l - maxLevel),
    tileOverlap: overlap, getTileWidth: () => tileSize, getTileHeight: () => tileSize };
  const read = vi.fn(async (level: number, area: Rect) => crop(archived[level], area));
  const repair = createPhysicsTileRepair(source, at, legacyScaleShapes, read);
  vi.stubGlobal('ImageData', ImageData);
  try {
    for (let level = maxLevel; level >= 0; level--) {
      const image = archived[level];
      for (let y = 0; y * tileSize < image.height; y++) for (let x = 0; x * tileSize < image.width; x++) {
        const left = Math.max(0, x * tileSize - overlap), top = Math.max(0, y * tileSize - overlap);
        const area = { x: left, y: top, w: Math.min((x + 1) * tileSize + overlap, image.width) - left,
          h: Math.min((y + 1) * tileSize + overlap, image.height) - top };
        const got = raster(crop(image, area)), expected = raster(crop(fresh[level], area));
        if (repair.affected(level, x, y)) await repair.apply(level, x, y, got as unknown as CanvasRenderingContext2D);
        expect(Buffer.from(got.getImageData(0, 0, area.w, area.h).data).equals(
          Buffer.from(expected.getImageData(0, 0, area.w, area.h).data)), `level ${level} tile ${x},${y}`).toBe(true);
      }
      if (level === maxLevel) expect(read).not.toHaveBeenCalled();
    }
    const reads = read.mock.calls.length;
    await repair.apply(0, 0, 0, raster(crop(archived[0], { x: 0, y: 0, w: 1, h: 1 })) as unknown as CanvasRenderingContext2D);
    expect(read).toHaveBeenCalledTimes(reads);
  } finally { vi.unstubAllGlobals(); }
});
