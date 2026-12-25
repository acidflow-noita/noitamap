import { createCanvas } from '@napi-rs/canvas';
import { expect, it, vi } from 'vitest';
import { installBakedCutouts, setBakedCutouts } from '../src/telescope/baked-cutouts';

type Point = { x: number; y: number };
const polygons = [
  [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 10 }, { x: 0, y: 10 }],
  [{ x: 1, y: 2 }, { x: 1, y: 6 }, { x: 3, y: 6 }, { x: 3, y: 2 }],
];

function fixture() {
  const item = {
    getContentSize: () => ({ x: 20, y: 10 }), getRotation: () => 0,
    source: { __bakedDzi: true, hasTransparency: () => true },
    imageToViewportCoordinates: (x: number, y: number) => ({ x: x + 2, y }),
    _croppingPolygons: [] as Point[][],
    setCroppingPolygons(p: Point[][]) { this._croppingPolygons = structuredClone(p); },
  };
  const layer = createCanvas(48, 20), background = createCanvas(48, 20);
  const ctx = layer.getContext('2d'), below = background.getContext('2d');
  below.fillStyle = 'red'; below.fillRect(0, 0, 48, 20);
  ctx.fillStyle = 'blue';
  const check = vi.fn(), before = vi.fn(() => below.drawImage(layer, 0, 0));
  const drawer = {
    viewport: { getFlip: () => false, getRotation: () => 0 },
    viewportCoordToDrawerCoord: ({ x, y }: Point) => ({ x: 2 * x, y: 2 * y }),
    getType: () => 'canvas', sketchContext: ctx, blendSketch: before,
    _drawTiles(image: typeof item) {
      check(image._croppingPolygons);
      ctx.fillRect(0, 0, 48, 20);
      this.blendSketch();
    },
  };
  installBakedCutouts(drawer);
  setBakedCutouts(item, polygons);
  return { drawer, check, before, item, below };
}

it('clears only the old sprite on the transparent sketch before the world blends', () => {
  const { drawer, check, before, item, below } = fixture();
  const mask = item._croppingPolygons;
  drawer._drawTiles(item);
  expect(before).toHaveBeenCalledOnce();
  expect(check).toHaveBeenCalledWith(null);
  expect(item._croppingPolygons).toBe(mask);
  expect(drawer.blendSketch).toBe(before);
  const pixels = below.getImageData(0, 0, 48, 20).data;
  for (let y = 0; y < 20; y++) for (let x = 0; x < 48; x++) {
    const hole = x >= 6 && x < 10 && y >= 4 && y < 12;
    if (pixels[(y * 48 + x) * 4] !== (hole ? 255 : 0)) throw Error('Incorrect crop');
  }
});

it('restores inherited drawing methods even when an individual tile fails', () => {
  const { drawer, check, before, item } = fixture();
  const pass = Object.create(drawer);
  const mask = item._croppingPolygons;
  check.mockImplementationOnce(() => { throw Error('tile failure'); });
  expect(() => pass._drawTiles(item)).toThrow('tile failure');
  expect(item._croppingPolygons).toBe(mask);
  expect(Object.hasOwn(pass, 'blendSketch')).toBe(false);
  expect(pass.blendSketch).toBe(before);
});

it('keeps native clipping for other masks, nontransparent tiles, and rotated views', () => {
  const { drawer, check, item } = fixture();
  drawer.viewport.getRotation = () => 30;
  drawer._drawTiles(item);
  drawer.viewport.getRotation = () => 0;
  item.source.hasTransparency = () => false;
  drawer._drawTiles(item);
  item.source.hasTransparency = () => true;
  item.setCroppingPolygons(polygons);
  drawer._drawTiles(item);
  expect(check).toHaveBeenCalledTimes(3);
  expect(check).not.toHaveBeenCalledWith(null);
});
