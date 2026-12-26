import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { crc32 } from 'node:zlib';
import { encode } from 'fast-png';
import { generationInputResolver } from '../build_scripts/vite-generation-inputs';
import { loadPNG, loadPNGBitmap, sanitizePng } from '../src/worldgen/png';

const input = vi.hoisted(() => ({
  preparedTemplate: vi.fn(), preparedWang: vi.fn(), getFromZipFirst: vi.fn(),
}));
vi.mock('../src/telescope/template-inputs', () => input);

const rgba = Uint8Array.of(255, 0, 3, 0, 66, 12, 19, 255, 3, 4, 99, 128);
const png = encode({ data: rgba, width: 3, height: 1, channels: 4 });
const path = '../data/wang_tiles/test.png';
const asBlob = (bytes: Uint8Array) => new Blob([Uint8Array.from(bytes)], { type: 'image/png' });
const pixels = { width: 3, height: 1, bitmap: null, data: rgba };
const bitmap = { width: 3, height: 1 };
const makeBitmap = vi.fn(async (_file: Blob) => bitmap);

function chunk(name: string, data = new Uint8Array(0)) {
  const bytes = Buffer.alloc(data.length + 12);
  bytes.writeUInt32BE(data.length);
  bytes.write(name, 4);
  bytes.set(data, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), data.length + 8);
  return bytes;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('createImageBitmap', makeBitmap);
  input.getFromZipFirst.mockResolvedValue(asBlob(png));
});
afterEach(() => { vi.unstubAllGlobals(); });

it('resolves aliases and relative PNG imports to one loader only inside the two known forks', () => {
  const root = resolve(import.meta.dirname, '..');
  const forks = ['noita-telescope', 'noita-telescope-vm'].map(folder => resolve(root, 'lib', folder, 'js'));
  const get = generationInputResolver(root, forks);
  const reader = resolve(root, 'src/worldgen/png.ts').replaceAll('\\', '/');
  for (const [i, folder] of forks.entries()) {
    expect(get((i ? 'noita-telescope-full-pixels' : 'noita-telescope') + '/png_sanitizer.js')).toBe(reader);
    expect(get(resolve(folder, 'png_sanitizer.js'))).toBe(reader);
    expect(get('./png_sanitizer.js', resolve(folder, 'pixel_scene_generation.js'))).toBe(reader);
  }
  expect(get('./png_sanitizer.js', resolve(root, 'other', 'index.js'))).toBeUndefined();
  expect(get('noita-telescope/png_sanitizer.js?raw')).toBeUndefined();
});

it('prefers independent prepared template bytes, then the Wang source, without decoding new bitmaps', async () => {
  input.preparedTemplate.mockReturnValueOnce(pixels);
  expect(await loadPNG(path, { bitmap: false })).toBe(pixels);
  expect(input.preparedWang).not.toHaveBeenCalled();
  input.preparedWang.mockResolvedValueOnce(pixels);
  expect(await loadPNG(path, { bitmap: false })).toBe(pixels);
  expect(input.preparedWang).toHaveBeenCalledExactlyOnceWith(path);
  expect(input.getFromZipFirst).not.toHaveBeenCalled();
  expect(makeBitmap).not.toHaveBeenCalled();
});

it('preserves transparent RGB, strips color profiles and passes the sanitized image to bitmap consumers', async () => {
  const profile = chunk('gAMA', Uint8Array.of(0, 0, 177, 143));
  const source = Buffer.concat([png.subarray(0, 33), profile, png.subarray(33)]);
  input.getFromZipFirst.mockResolvedValue(asBlob(source));
  expect(await loadPNG(path, { bitmap: false })).toEqual(pixels);
  expect(makeBitmap).not.toHaveBeenCalled();
  expect(await loadPNG(path)).toEqual({ ...pixels, bitmap });
  expect(await loadPNGBitmap(path)).toBe(bitmap);
  expect(makeBitmap).toHaveBeenCalledTimes(2);
  const clean = await sanitizePng(path);
  expect(clean.type).toBe('image/png');
  expect(Buffer.from(await clean.arrayBuffer()).includes('gAMA')).toBe(false);
  for (const [file] of makeBitmap.mock.calls)
    expect(Buffer.from(await file.arrayBuffer()).equals(Buffer.from(await clean.arrayBuffer()))).toBe(true);
});

it('keeps truecolor transparency keys and bypasses prepared pixels for default bitmap requests', async () => {
  const rgb = encode({ data: Uint8Array.of(246, 7, 99, 246, 7, 98), width: 2, height: 1, channels: 3 });
  const key = chunk('tRNS', Uint8Array.of(0, 246, 0, 7, 0, 99));
  input.getFromZipFirst.mockResolvedValue(asBlob(Buffer.concat([rgb.subarray(0, 33), key, rgb.subarray(33)])));
  const image = await loadPNG(path);
  expect(image.data).toEqual(Uint8Array.of(246, 7, 99, 0, 246, 7, 98, 255));
  expect(input.preparedTemplate).not.toHaveBeenCalled();
  expect(input.preparedWang).not.toHaveBeenCalled();
});

it('keeps the archive error and the no-bitmap behavior of a headless caller', async () => {
  vi.stubGlobal('createImageBitmap', undefined);
  input.getFromZipFirst.mockRejectedValueOnce(Error('missing archive entry'));
  await expect(loadPNG(path)).rejects.toThrow('missing archive entry');
  expect(await loadPNG(path)).toEqual(pixels);
  expect(await loadPNGBitmap(path)).toBeNull();
});

it('rejects malformed source ranges, impossible dimensions and corrupt chunks without a bitmap allocation', async () => {
  const afterHead = (extra: Uint8Array) => Buffer.concat([png.subarray(0, 33), extra, png.subarray(33)]);
  const badSignature = Uint8Array.from(png), badRange = Uint8Array.from(png), badCrc = Uint8Array.from(png);
  badSignature[0] = 0;
  badRange[8] = 255;
  badCrc[31] ^= 1;
  const ihdr = Uint8Array.from(png.subarray(16, 29));
  new DataView(ihdr.buffer).setUint32(0, 0x7fffffff);
  const huge = Buffer.concat([png.subarray(0, 8), chunk('IHDR', ihdr), png.subarray(33)]);
  for (const invalid of [badSignature, badRange, badCrc, huge, new Uint8Array(2 * 1024 * 1024 + 1),
    png.subarray(0, 2), png.subarray(0, -1), afterHead(png.subarray(8, 33)), afterHead(chunk('ZZZZ')),
    afterHead(chunk('tRNS')), afterHead(Buffer.concat(Array(512).fill(chunk('tEXt'))))]) {
    input.getFromZipFirst.mockResolvedValueOnce(asBlob(invalid));
    await expect(loadPNG(path)).rejects.toThrow(/PNG/);
  }
  expect(makeBitmap).not.toHaveBeenCalled();
});
