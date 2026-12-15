import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { afterEach, expect, it } from 'vitest';
import { paintCaptureTile, paintRegularPyramid, prepaintRegularCapture } from '../build_scripts/prepaint-regular-capture.mjs';
import { levelSize, reduce2 } from '../build_scripts/terrain-pyramid.mjs';
import definitions from '../src/data/tilesources.json';
import { chunk, firstLevel, gridWidth, nativeLevel, worldRows } from '../src/regular-background/tiles';

const temporary: string[] = [];
async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'regular-capture-'));
  temporary.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true });
});

const black = [0, 0, 0, 255], red = [160, 0, 0, 255], green = [0, 191, 0, 255];
const rgba = (width: number, height: number, color = black) =>
  Buffer.alloc(width * height * 4, Buffer.from(color));
const webp = (data: Buffer, width: number, height: number) =>
  sharp(data, { raw: { width, height, channels: 4 } }).webp({ lossless: true, effort: 0 }).toBuffer();
const pixel = ({ data, width }: { data: Buffer; width: number }, x: number, y: number) =>
  [...data.subarray((y * width + x) * 4, (y * width + x + 1) * 4)];

it('preserves the roof, transparent sky and non-black artwork in the two-pixel gutters', async () => {
  const ids = Buffer.alloc(gridWidth * worldRows);
  ids[0] = 1;
  ids[1] = 2;
  ids[gridWidth] = 2;
  const cells = [rgba(512, 512, red), rgba(512, 512, green)];
  const pixels = rgba(514, 516);
  const roof = [1, 0, 0, 255];
  pixels.fill(Buffer.from(roof), 2 * 514 * 4, 42 * 514 * 4);
  pixels.set([0, 0, 0, 0], (42 * 514 + 10) * 4);
  pixels.set([0, 0, 0, 128], (42 * 514 + 11) * 4);
  const source = await webp(pixels, 514, 516);
  const tile = { x: 0, y: 48, level: 17, column: 0 };
  const bounds = { width: 36352, height: 73728 };
  const result = await paintCaptureTile(source, tile, bounds, ids.toString('latin1'), cells);
  expect(pixel(result, 0, 1)).toEqual(black);
  expect(pixel(result, 511, 41)).toEqual(roof);
  expect(pixel(result, 513, 41)).toEqual(roof);
  expect(pixel(result, 10, 42)).toEqual([0, 0, 0, 0]);
  expect(pixel(result, 11, 42)).toEqual([0, 0, 0, 128]);
  expect(pixel(result, 511, 42)).toEqual(red);
  expect(pixel(result, 512, 42)).toEqual(green);
  expect(pixel(result, 4, 513)).toEqual(red);
  expect(pixel(result, 4, 514)).toEqual(green);
  expect(pixel(result, 513, 515)).toEqual(black);
  expect((await sharp(result.bytes).ensureAlpha().raw().toBuffer()).equals(result.data)).toBe(true);
  expect((await paintCaptureTile(source, { ...tile, y: 15 }, bounds, ids.toString('latin1'), cells)).bytes).toBe(source);
  const staticOnly = await webp(rgba(514, 516, roof), 514, 516);
  expect((await paintCaptureTile(staticOnly, tile, bounds, ids.toString('latin1'), cells)).bytes).toBe(staticOnly);
});

it.each([0, 70])('keeps the native shared column continuous at capture %i', async column => {
  const ids = Buffer.alloc(gridWidth * worldRows);
  ids[column + 69] = 1;
  ids[column + 70] = 2;
  const other = rgba(512, 512, green);
  other.set([14, 25, 36, 255], 0);
  const art = [rgba(512, 512, red), other];
  const bytes = await webp(rgba(514, 516), 514, 516);
  const paint = (x: number, column: number) => paintCaptureTile(bytes, { x, y: 48, level: nativeLevel, column },
    { width: column === 140 ? 35840 : 36352, height: 73728 }, ids.toString('latin1'), art);
  const [west, east] = await Promise.all([paint(70, column), paint(0, column + 70)]);
  expect(pixel(west, 1, 2)).toEqual(red);
  expect(pixel(west, 2, 2)).toEqual([14, 25, 36, 255]);
  expect(pixel(east, 0, 2)).toEqual([14, 25, 36, 255]);
  for (let y = 0; y < 516; y++) {
    const start = y * 514 * 4;
    expect(west.data.subarray(start + 8, start + 514 * 4).equals(east.data.subarray(start, start + 512 * 4))).toBe(true);
  }
});

it('rejects wrong file formats and dimensions even when the area needs no paint', async () => {
  const tile = { x: 0, y: 0, level: firstLevel, column: 70 }, bounds = { width: 71, height: 144 };
  const png = await sharp(rgba(71, 144), { raw: { ...bounds, channels: 4 } }).png().toBuffer();
  const short = await webp(rgba(70, 144), 70, 144);
  for (const input of [png, short]) await expect(paintCaptureTile(input, tile, bounds, '', [])).rejects.toThrow('71x144 WebP');
});

it('reduces the combined roof and background before painting a coarser tile', async () => {
  const ids = Buffer.alloc(gridWidth * worldRows * 2);
  ids[0] = 1;
  const raw = rgba(514, 516);
  raw.set(green, 2 * 514 * 4);
  const mixed = new Map<number, Buffer>();
  const native = await paintCaptureTile(await webp(raw, 514, 516), { level: 17, x: 0, y: 48, column: 0 },
    { width: 36352, height: 73728 }, ids.toString('latin1'), [rgba(512, 512, red)], mixed);
  expect(pixel(native, 0, 2)).toEqual(green);
  expect(mixed.size).toBe(1);
  mixed.set(0, reduce2(mixed.get(0)!, 512, 512).data);
  const old = rgba(514, 516);
  old.set([0, 48, 0, 255], 2 * 514 * 4);
  const small = await paintCaptureTile(await webp(old, 514, 516), { level: 16, x: 0, y: 24, column: 0 },
    { width: 18176, height: 36864 }, ids.toString('latin1'), [rgba(256, 256, red)], mixed);
  expect(pixel(small, 0, 2)).toEqual([120, 48, 0, 255]);
  expect(pixel(small, 1, 2)).toEqual(red);
  expect(pixel(small, 0, 1)).toEqual(black);
});

it('keeps Hell on the final biome row and reduces all eight thumbnails from the painted level', async () => {
  const dir = await scratch(), source = join(dir, 'input'), output = join(dir, 'output');
  // A narrow test crop exercises the full vertical pyramid without storing a whole capture.
  const image = { Size: { Width: 3, Height: 128 * chunk } };
  const files = new Map<string, Promise<Buffer>>();
  for (let level = nativeLevel; level >= firstLevel; level--) {
    const { width, height } = levelSize(image.Size.Width, image.Size.Height, nativeLevel, level);
    await mkdir(join(source, String(level)), { recursive: true });
    for (let y = 0; y * chunk < height; y++) {
      const h = Math.min(height, y * chunk + chunk + 2) - Math.max(0, y * chunk - 2);
      const key = width + 'x' + h;
      if (!files.has(key)) files.set(key, webp(rgba(width, h), width, h));
      await writeFile(join(source, String(level), '0_' + y + '.webp'), await files.get(key)!);
    }
  }
  const grid = Buffer.alloc(gridWidth * worldRows * 2);
  for (let y = 47; y < 2 * worldRows; y++) grid[y * gridWidth] = 1;
  const summary = await paintRegularPyramid(source, output, image, 0, { grid, cells: [rgba(chunk, chunk, red)] });
  const readLevel = async (level: number) => sharp(await readFile(join(output, String(level), '0_0.webp')))
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const level8 = await readLevel(firstLevel);
  expect(pixel({ width: 1, data: level8.data }, 0, 94)).toEqual(black);
  for (let y = 95; y < level8.info.height; ++y) expect(pixel({ width: 1, data: level8.data }, 0, y)).toEqual(red);
  let previous = { data: level8.data, width: level8.info.width, height: level8.info.height };
  for (let level = firstLevel - 1; level >= 0; --level) {
    const { data, info } = await readLevel(level);
    previous = reduce2(previous.data, previous.width, previous.height);
    expect([info.width, info.height]).toEqual([previous.width, previous.height]);
    expect(data.equals(previous.data)).toBe(true);
  }
  const sha = createHash('sha256');
  let count = 0;
  for (let level = nativeLevel; level >= 0; --level) {
    const names = await readdir(join(output, String(level)));
    for (let y = 0; y < names.length; ++y) {
      const path = level + '/0_' + y + '.webp';
      const bytes = await readFile(join(output, path));
      sha.update(path + ' ' + createHash('sha256').update(bytes).digest('hex') + '\n');
      ++count;
    }
  }
  expect(summary.tilesSha256).toBe(sha.digest('hex'));
  expect(summary.reducedTiles).toBe(8);
  expect(summary.tileCount).toBe(count);
});

it('refuses an existing or nested destination and never publishes a partial or mismatched capture', async () => {
  const dir = await scratch(), source = join(dir, 'public'), output = join(dir, 'destination');
  const entry = definitions['dynamic-main-branch'][0], dzi = join(source, new URL(entry.url).pathname);
  await mkdir(dirname(dzi), { recursive: true });
  await writeFile(dzi, entry.dziContent);
  await expect(prepaintRegularCapture(source, source)).rejects.toThrow('new output');
  await expect(prepaintRegularCapture(source, join(source, 'tmp', 'baked'))).rejects.toThrow('outside');
  if (process.platform !== 'win32') {
    await symlink(source, join(dir, 'alias'));
    await expect(prepaintRegularCapture(source, join(dir, 'alias', 'baked'))).rejects.toThrow('outside');
  }
  await expect(prepaintRegularCapture(source, output)).rejects.toThrow('Missing Regular tile');
  await expect(readFile(dzi, 'utf8')).resolves.toBe(entry.dziContent);
  await writeFile(join(source, 'currentVersion.txt'), 'regular-bg-v1-1780000000');
  await expect(prepaintRegularCapture(source, output)).rejects.toThrow('already painted');
  await writeFile(dzi, entry.dziContent.replace('"Overlap":"2"', '"Overlap":"1"'));
  await expect(prepaintRegularCapture(source, output)).rejects.toThrow('differs');
  expect(await readdir(dir)).not.toContain('destination');
  expect(await readdir(source)).not.toContain('tmp');
});

it.skipIf(process.platform === 'win32')('rejects symlinks in the source instead of copying private files', async () => {
  const dir = await scratch(), source = join(dir, 'public');
  await mkdir(source);
  await writeFile(join(dir, 'private.txt'), 'private');
  await symlink(join(dir, 'private.txt'), join(source, 'linked'));
  await expect(prepaintRegularCapture(source, join(dir, 'baked'))).rejects.toThrow('Only regular files');
  expect(await readdir(dir)).not.toContain('baked');
});
