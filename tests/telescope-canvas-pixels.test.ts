// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { ImageData as NativeImageData, createCanvas } from '@napi-rs/canvas';
import { putTelescopeImageData } from '../src/telescope/telescope-canvas-pixels';

beforeEach(() => {
  vi.stubGlobal('ImageData', NativeImageData);
  vi.stubGlobal('CanvasRenderingContext2D', createCanvas(1, 1).getContext('2d').constructor);
});
afterEach(() => { vi.unstubAllGlobals(); });
vi.mock('virtual:noitamap-telescope-asset-identity', () => ({ provenance: 'test-identity' }));

it('leaves browser canvas, bitmap, fetch and image APIs untouched when loading the world reader', async () => {
  vi.resetModules();
  const prototype = CanvasRenderingContext2D.prototype;
  const before = [prototype.putImageData, prototype.drawImage, prototype.getImageData, window.createImageBitmap];
  const fetch = globalThis.fetch;
  const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  const { fetchWorldAsset } = await import('../src/worldgen/terrain-assets');
  await expect(fetchWorldAsset('https://example.invalid/data/a.png')).rejects.toThrow();
  expect(globalThis.fetch).toBe(fetch);
  expect(Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')).toEqual(src);
  expect(document.getElementById('telescope-shim')).toBeNull();
  expect([prototype.putImageData, prototype.drawImage, prototype.getImageData, window.createImageBitmap]).toEqual(before);
});

it('retains exact legacy encoder pixels only for an explicit Telescope output', () => {
  const pixels = new NativeImageData(new Uint8ClampedArray([11, 22, 33, 255]), 1, 1);
  const canvas = { width: 1, height: 1 } as any, putImageData = vi.fn();
  putTelescopeImageData({ canvas, putImageData } as any, pixels as unknown as ImageData);
  expect(putImageData).toHaveBeenCalledWith(pixels, 0, 0);
  pixels.data.fill(0);
  expect([...canvas.__noitamap_rawImageData.data]).toEqual([11, 22, 33, 255]);
  expect(canvas.__noitamap_rawImageData).not.toBe(pixels);
});
