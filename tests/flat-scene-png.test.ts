import { convertIndexedToRgb, decode } from 'fast-png';
import { expect, it, vi } from 'vitest';
import { flatPng } from '../build_scripts/prepare-scene-art';

vi.mock('../src/data-archive', () => ({ getDataZip: vi.fn() }));

it('indexes transparent colors without losing hidden RGB or changing palette alpha', () => {
  const colors = [[133, 1, 7, 255], [4, 3, 2, 0], [255, 0, 1, 255], [8, 10, 231, 0]];
  const pixels = new Uint8ClampedArray(256 * 256 * 4);
  for (let i = 0; i < pixels.length; i += 4) pixels.set(colors[(i / 4 + Math.floor(i / 60)) % 4], i);
  const image = decode(flatPng(pixels, 256, 256));
  expect(image.palette).toHaveLength(colors.length);
  expect(Buffer.from(convertIndexedToRgb(image)).equals(Buffer.from(pixels))).toBe(true);
});

it.each(['small', 'opaque', 'many colors'])('keeps the complete RGBA PNG for %s artwork', mode => {
  const width = mode === 'small' ? 2 : 512;
  const pixels = new Uint8ClampedArray(width * 4);
  for (let i = 0; i < width; i++) pixels.set(
    [i & 255, mode === 'opaque' ? 0 : i >> 8, 38, i || mode === 'opaque' ? 255 : 0], i * 4);
  const image = decode(flatPng(pixels, width, 1));
  expect(image.palette).toBeUndefined();
  expect(Buffer.from(image.data).equals(Buffer.from(pixels))).toBe(true);
});
