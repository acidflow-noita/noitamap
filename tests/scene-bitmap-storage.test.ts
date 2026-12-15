import { afterEach, expect, it, vi } from 'vitest';
import { decodeSceneBitmap, encodeSceneBitmap } from '../src/telescope/scene-bitmap-storage';

afterEach(() => vi.unstubAllGlobals());

function fixture(width: number, height: number, data: Uint8ClampedArray) {
  const convertToBlob = vi.fn(async () => new Blob(['png'], { type: 'image/png' }));
  const ctx = { canvas: { width, height, convertToBlob }, getImageData: () => ({ data }) };
  const draw = vi.fn((input: unknown) => Promise.resolve(input));
  vi.stubGlobal('createImageBitmap', draw);
  vi.stubGlobal('ImageData', class {
    constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
  });
  return { draw, convertToBlob, save: () => encodeSceneBitmap(ctx as unknown as OffscreenCanvasRenderingContext2D) };
}

it('uses native PNG when the scene has only solid pixels and transparent cutouts', async () => {
  const t = fixture(2, 1, new Uint8ClampedArray([24, 155, 54, 255, 0, 0, 0, 0]));
  const blob = (await t.save())!;
  expect(t.convertToBlob).toHaveBeenCalledOnce();
  await decodeSceneBitmap({ blob, width: 2, height: 1 });
  expect(t.draw).toHaveBeenCalledExactlyOnceWith(blob);
});

it.each([true, false])('round-trips every green and alpha pairing with native compression %s', async compressed => {
  if (!compressed) vi.stubGlobal('CompressionStream', undefined);
  const data = new Uint8ClampedArray(256 * 256 * 4);
  for (let alpha = 0; alpha < 256; ++alpha) for (let green = 0; green < 256; ++green)
    data.set([240, green, 0, alpha], (alpha * 256 + green) * 4);
  const t = fixture(256, 256, data);
  const blob = (await t.save())!;
  expect(t.convertToBlob).not.toHaveBeenCalled();
  if (compressed) expect(blob.size).toBeLessThan(data.byteLength);
  else expect(blob.size).toBe(data.byteLength);
  const image = await decodeSceneBitmap({ blob, width: 256, height: 256 }) as unknown as ImageData;
  expect([image.width, image.height]).toEqual([256, 256]);
  expect(Buffer.from(image.data).equals(Buffer.from(data))).toBe(true);
});

it('rejects incorrect dimensions, damaged streams and excess data before making a cached bitmap', async () => {
  const t = fixture(50, 40, new Uint8ClampedArray(50 * 40 * 4).fill(175));
  const blob = (await t.save())!;
  expect(blob.size).toBeLessThan(50 * 40 * 4);
  for (const [width, height] of [[0, 40], [50, 0], [1.1, 1], [50, 39], [50, 41], [8192, 8192]]) {
    await expect(decodeSceneBitmap({ blob, width, height })).rejects.toThrow();
  }
  await expect(decodeSceneBitmap({ blob: blob.slice(0, -2, blob.type), width: 50, height: 40 })).rejects.toThrow();
  expect(t.draw).not.toHaveBeenCalled();
});
