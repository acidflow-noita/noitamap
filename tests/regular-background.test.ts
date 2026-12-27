import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { regularBackdrop } from '../build_scripts/regular-background';
import { templeOverview } from '../build_scripts/regular-temple-overview.mjs';
import sharp from 'sharp';
import { getTileData } from '../src/data_sources/tile_data';
import { installRegularBackground } from '../src/regular-background/capture';
import { backdropCells, firstLevel, gridWidth, hellTemples, includesTemple, regularCaptureColumn, stampBackdrop } from '../src/regular-background/tiles';
import { decodePngToRgba } from '../src/telescope/png-decode';

const root = resolve(import.meta.dirname, '..');
const capture = getTileData('dynamic-main-branch');
const prepared = regularBackdrop(root);

it('recognizes only the Regular grid and preserves the shared column between adjacent captures', () => {
  expect(capture.map(regularCaptureColumn)).toEqual([70, 0, 140]);
  for (const [field, value] of [['TileSize', 256], ['Overlap', 1], ['Size', { Width: 35840, Height: 73728 }]] as const) {
    const def = JSON.parse(capture[0].dziContent);
    def.Image[field] = value;
    expect(() => regularCaptureColumn({ dziContent: JSON.stringify(def) })).toThrow('capture bounds');
  }
});

it('uses the original native texture phase and applies the last row through Hell', async () => {
  const { grid, cells } = await prepared;
  const image = (name: string) => decodePngToRgba(Uint8Array.from(readFileSync(
    resolve(root, 'public/biome_bg/background_' + name + '.png'))).buffer);
  const at = (x: number, y: number) => cells[grid[y * gridWidth + x] - 1];
  for (const start of [0, 70, 140]) {
    let main = 0, hell = 0;
    for (let y = 0; y < 96; y++) for (let x = 0; x < 70; x++)
      if (at(start + x, y)) y < 48 ? main++ : hell++;
    expect([main, hell]).toEqual([803, 768]);
    for (const [col, row, file] of [[44, 36, 'wandcave'], [62, 24, 'fungiforest_01'], [35, 14, 'coalmine']] as const) {
      const tile = at(start + col, row), texture = image(file);
      expect(tile).toBeDefined();
      for (const x of [0, 1, 88, 95, 96, 255, 511]) for (const y of [0, 11, 95, 96, 123, 511]) {
        const sx = (((start + col - 70) * 512 + x) % texture.width + texture.width) % texture.width;
        const sy = (row * 512 + y) % texture.height;
        const pixel = (sy * texture.width + sx) * 4;
        expect([...tile.subarray((y * 512 + x) * 4, (y * 512 + x + 1) * 4)])
          .toEqual([...texture.data.subarray(pixel, pixel + 4)]);
      }
    }
    expect(at(start + 35, 47)).toBe(at(start + 35, 95));
  }
  expect(at(44, 36)).not.toBe(at(114, 36));
  expect(at(114, 36)).not.toBe(at(184, 36));
});

it('keeps the four shared gutter pixels identical and never paints outside owned cells', async () => {
  const { cells, grid } = await prepared;
  const data = grid.toString('latin1');
  function draw(x: number, y: number, column: number) {
    const tile = { x, y, column, level: 17 };
    const pixels = new Uint32Array(516 * 516).fill(0xff000000);
    const entries = backdropCells(data, tile, 516, 516);
    for (const cell of entries) {
      const art = cells[cell.tile];
      stampBackdrop(pixels, 516, cell, new Uint32Array(art.buffer, art.byteOffset, art.length / 4), 512);
    }
    return pixels;
  }
  for (const column of [0, 70, 140]) {
    const west = draw(44, 84, column), east = draw(45, 84, column), south = draw(44, 85, column);
    for (let row = 0; row < 516; row++) {
      const first = row * 516;
      const a = west.subarray(first + 512, first + 516);
      const b = east.subarray(first, first + 4);
      if (a.some((p, i) => p !== b[i])) throw Error('Mismatched horizontal gutter ' + row);
    }
    expect(west.subarray(512 * 516)).toEqual(south.subarray(0, 4 * 516));
    expect(backdropCells(data, { level: 17, column, x: 35, y: 2 }, 516, 516)).toEqual([]);
    expect(backdropCells(data, { level: firstLevel, column, x: 0, y: 0 }, 70, 144)).toHaveLength(1571);
  }
});

it('preserves the temple roof, adjacent rock, air and colored marks inside a biome cell', () => {
  const black = 0xff000000;
  const captured = new Uint32Array([black, black, 0xff171617, 0, black, 0xff2d64e7, 0x80000000, black]);
  const art = new Uint32Array([1, 2, 3, 4]).fill(0xff212023);
  stampBackdrop(captured, 4, { tile: 0, left: 1, top: 0 }, art, 2);
  expect([...captured]).toEqual([black, 0xff212023, 0xff171617, 0, black, 0xff2d64e7, 0x80000000, black]);
});

it('bakes only the two Hell structures and preserves the underlying live background', async () => {
  const { grid, cells, temples } = await prepared;
  const footprints = new Set<number>();
  for (const col of [0, 70, 140]) for (const t of hellTemples) {
    for (let i = 0; i < t.h; i++) for (let j = 0; j < t.w; j++) {
      const index = (t.y + i - 48) * gridWidth + col + t.x + j;
      footprints.add(index);
      expect(grid[index]).toBe(grid[47 * gridWidth + col + t.x + j]);
      expect(temples.grid[index]).toBeGreaterThan(cells.length);
      expect(temples.cells[temples.grid[index] - 1].equals(cells[grid[index] - 1])).toBe(false);
    }
    expect(includesTemple({ x: t.x - 1, y: t.y, level: 17 })).toBe(true);
    expect(includesTemple({ x: t.x - 2, y: t.y, level: 17 })).toBe(false);
    for (let level = 0; level <= 17; level++) {
      const scale = 2 ** (17 - level);
      expect(includesTemple({ x: Math.floor(t.x / scale), y: Math.floor(t.y / scale), level })).toBe(true);
    }
  }
  expect(footprints.size).toBe(45);
  const preview = templeOverview(await prepared);
  const { data, info } = await sharp(resolve(root, 'src/regular-background/overview/temples.webp'))
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect([info.width, info.height]).toEqual([preview.width, preview.height]);
  expect(data.equals(preview.data)).toBe(true);
  for (let i = 0; i < grid.length; i++)
    if (!footprints.has(i) && grid[i] !== temples.grid[i]) throw Error('Unexpected temple square ' + i);
  for (const t of hellTemples) {
    const center = (t.y - 47) * gridWidth + t.x + 1;
    const copies = [0, 70, 140].map(col => temples.cells[temples.grid[center + col] - 1]);
    expect(copies[0].equals(copies[1]) || copies[1].equals(copies[2]) || copies[0].equals(copies[2])).toBe(false);
  }
});

describe('Regular capture publication', () => {
  afterEach(() => vi.unstubAllGlobals());
  function fixture(stamp = 'regular-bg-v1-1797300000') {
    const events = () => {
      const handlers = new Map<string, Set<Function>>();
      return {
        addHandler(name: string, fn: Function) {
          if (!handlers.has(name)) handlers.set(name, new Set());
          handlers.get(name)!.add(fn);
        },
        removeHandler(name: string, fn: Function) { handlers.get(name)?.delete(fn); },
        raiseEvent(name: string, detail?: unknown) { handlers.get(name)?.forEach(fn => fn(detail)); },
      };
    };
    const images: any[] = [];
    vi.stubGlobal('Image', class {
      complete = false;
      naturalWidth = 516;
      naturalHeight = 516;
      removeAttribute = vi.fn();
      constructor() { images.push(this); }
    });
    const original = { canvas: { width: 516, height: 516 } };
    const get = (_tile: any) => original;
    const world = { ...events(), _items: [] as any[] };
    const viewer = { ...events(), world, forceRedraw: vi.fn(), __regularBackground: false,
      drawer: { getType: () => 'canvas', getDataToDraw: get } };
    const url = capture[0].url, origin = new URL(url).origin;
    const source = { __staticBackground: true, queryParams: '?v=' + stamp, width: 36352,
      tilesUrl: url.replace(/\.dzi$/, '_files/'), maxLevel: 17 };
    const item = { source, getDrawArea: () => ({ x: 30 / 71, y: 99 / 71, width: .03, height: .03 }) };
    const tile = { x: 30, y: 99, level: 17, tiledImage: item };
    let resolve!: (value: string) => void;
    const promise = new Promise<string>(accept => { resolve = accept; });
    const check = { promise, resolve }, failure = vi.fn();
    installRegularBackground(viewer, [{ tileSource: source }], {
      mapName: 'dynamic-main-branch', pending: new Map([[origin, check.promise]]),
      cached: { [origin]: stamp }, unconfirmed: new Set(),
    }, failure);
    const draw = (t = tile) => viewer.drawer.getDataToDraw(t).canvas;
    return { viewer, images, item, tile, get, draw, failure, check, base: original.canvas };
  }

  it('keeps ordinary openings free of preview requests and draws each available tile without blocking', () => {
    const f = fixture();
    expect(f.viewer.__regularBackground).toBe(true);
    expect(f.draw({ ...f.tile, x: 35, y: 62 })).toBe(f.base);
    expect(f.images).toHaveLength(0);
    expect(f.draw()).toBe(f.base);
    const image = f.images[0];
    expect(image.src).toMatch(/_files\/temples\/17\/30_99\.webp\?v=regular-bg-v1-1797300000$/);
    image.complete = true;
    image.onload();
    expect(f.draw()).toBe(image);
    expect(f.images).toHaveLength(1);
    f.viewer.world._items.push({ source: { canPresentTerrain: () => true } });
    expect(f.draw()).toBe(f.base);
    expect(f.viewer.drawer.getDataToDraw).toBe(f.get);
    expect(f.viewer.__regularBackground).toBe(true);
    f.viewer.raiseEvent('map-change-start');
    expect(f.viewer.__regularBackground).toBe(false);
  });

  it('retires the presentation before a baked daily and ignores late images and version checks', async () => {
    const f = fixture();
    f.draw();
    f.viewer.world.raiseEvent('add-item', { item: { source: { __bakedDzi: true } } });
    expect(f.images[0].removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    f.images[0].complete = true;
    f.images[0].onload();
    expect(f.viewer.forceRedraw).not.toHaveBeenCalled();
    expect(f.draw()).toBe(f.base);
    f.viewer.raiseEvent('before-destroy');
    f.check.resolve('1772697330');
    await f.check.promise;
    expect(f.failure).not.toHaveBeenCalled();
  });

  it('uses live artwork for an old capture or a rollback', async () => {
    expect(fixture('1772697330').viewer.__regularBackground).toBe(false);
    const f = fixture();
    f.check.resolve('1772697330');
    await f.check.promise;
    expect(f.failure).toHaveBeenCalledOnce();
    expect(f.viewer.drawer.getDataToDraw).toBe(f.get);
    expect(f.viewer.__regularBackground).toBe(false);
  });
});
