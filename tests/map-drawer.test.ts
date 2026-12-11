import { describe, expect, it, vi } from 'vitest';
import { packScenes, useSpriteBatch } from '../src/telescope/sprite-batch';
import { mapDrawer } from '../src/telescope/map-drawer';

const sprite = (w: number, h: number, x: number, image = { width: w, height: h } as ImageBitmap) =>
  ({ width: w, height: h, bitmap: image, x, y: 10 });

describe('resident scene atlas', () => {
  it('uses the spatial index for a close view even on a high density canvas', () => {
    const area = { left: 103, top: 30, right: 423, bottom: 210, scale: 4 };
    expect(useSpriteBatch(area, 100000, 70000)).toBe(false);
    expect(useSpriteBatch({ ...area, right: 50000, bottom: 45000, scale: .01 }, 100000, 70000)).toBe(true);
  });

  it('shares identical bitmaps and keeps paint order, scale and distinct world positions', () => {
    const first = sprite(3, 2, -100);
    const pack = packScenes([first, sprite(2, 5, 11), sprite(9, 6, 33.5, first.bitmap)], 12, 1024)!;
    expect(pack.atlas).toHaveLength(2);
    expect(Array.from(pack.vertices)).toEqual([
      -100, 10, 3, 2, 0, 5, 3, 2,
      11, 10, 2, 5, 0, 0, 2, 5,
      33.5, 10, 9, 6, 0, 5, 3, 2,
    ]);
    expect([pack.width, pack.height]).toEqual([3, 7]);
  });
  it('rejects empty, oversized or over-budget atlases, including shelf padding', () => {
    expect(packScenes([], 4096, 256)).toBeUndefined();
    expect(packScenes([sprite(0, 2, 0)], 4096, 256)).toBeUndefined();
    expect(packScenes([sprite(4, 2, 0)], 3, 256)).toBeUndefined();
    expect(packScenes([sprite(3, 2, 0), sprite(2, 5, 0)], 12, 80)).toBeUndefined();
  });
});

it('owns the marker pass outside the tile world and tears down obsolete layers exactly once', () => {
  const order: string[] = [];
  const viewport = {}, context = {};
  const viewer = { forceRedraw: vi.fn() };
  class CanvasDrawer {
    viewer = viewer;
    viewport = viewport;
    context = context;
    draw() { order.push('tiles'); }
    destroy() { order.push('destroy'); }
  }
  const Drawer = mapDrawer({ CanvasDrawer, Point: class { constructor(public x: number, public y: number) {} } });
  const drawer = new Drawer();
  const source = () => ({
    __drawViewport: vi.fn(() => order.push('markers')), destroy: vi.fn(),
  });
  const a = source(), b = source(), first = new AbortController(), next = new AbortController();
  const layer = drawer.setMarkers(a, -30, 50, first.signal);
  expect(layer.imageToViewportCoordinates(5, 8)).toEqual({ x: -25, y: 58 });
  drawer.draw([]);
  expect(a.__drawViewport).toHaveBeenCalledWith(context, layer, viewport);
  const replacement = drawer.setMarkers(b, 0, 0, next.signal);
  first.abort();
  drawer.terrainDraw = () => order.push('terrain');
  drawer.draw([]);
  expect(b.__drawViewport).toHaveBeenCalledWith(context, replacement, viewport);
  drawer.destroy();
  next.abort();
  expect(a.destroy).toHaveBeenCalledTimes(1);
  expect(b.destroy).toHaveBeenCalledTimes(1);
  expect(order).toEqual(['tiles', 'markers', 'terrain', 'markers', 'destroy']);
});
