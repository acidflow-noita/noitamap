import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TileInvalidatedEvent } from 'openseadragon';
import { regularBackdrop } from '../build_scripts/vite-regular-background';
import { getTileData } from '../src/data_sources/tile_data';
import { installRegularBackground } from '../src/regular-background/capture';
import { backdropCells, firstLevel, gridWidth, regularCaptureColumn, stampBackdrop } from '../src/regular-background/tiles';
import { decodePngToRgba } from '../src/telescope/png-decode';

const root = resolve(import.meta.dirname, '..');
const capture = getTileData('dynamic-main-branch');
const prepared = regularBackdrop(root, () => {});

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
  const at = (x: number, y: number) => cells[grid[Math.min(47, y) * gridWidth + x] - 1];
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

describe('Regular capture publication', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
  function fixture() {
    vi.useFakeTimers();
    const handlers = new Map<string, Function>();
    const viewer = {
      __regularBackground: false,
      addHandler: (key: string, fn: Function) => handlers.set(key, fn),
      removeHandler: (key: string) => handlers.delete(key),
    };
    const post = vi.fn(), stop = vi.fn(), failure = vi.fn();
    let worker: any;
    vi.stubGlobal('Worker', class {
      postMessage = post;
      terminate = stop;
      constructor() { worker = this; }
    });
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('createImageBitmap', vi.fn());
    const source = { __staticBackground: true, __bakedDzi: false, queryParams: '?v=11',
      tilesUrl: capture[0].url.replace(/\.dzi$/, '_files/'), maxLevel: 17, getTileBounds: () => ({ width: 516, height: 516 }) };
    const get = vi.fn(async () => new Blob(['raw'])), set = vi.fn(), reset = vi.fn(), outdated = vi.fn(async () => false);
    const event = { getData: get, setData: set, resetData: reset, outdated,
      tile: { level: 17, x: 35, y: 62 }, tiledImage: { source } } as unknown as TileInvalidatedEvent;
    installRegularBackground(viewer, [{ tileSource: source }], failure);
    const render = () => handlers.get('tile-invalidated')?.(event);
    const reply = (data: object) => worker.onmessage({ data: { id: post.mock.calls.at(-1)?.[0].id, ...data } });
    return { viewer, source, handlers, render, reply, post, stop, failure, get, set, reset, outdated };
  }
  it('leaves completed capture versions, baked dailies and other tile sources untouched', async () => {
    const f = fixture();
    expect(f.viewer.__regularBackground).toBe(true);
    f.source.queryParams = '?v=regular-bg-v1-1797300000';
    await f.render();
    f.source.queryParams = '?v=1797300000';
    f.source.__bakedDzi = true;
    await f.render();
    f.source.__bakedDzi = false;
    f.source.tilesUrl = 'https://another.example/';
    await f.render();
    expect(f.get).not.toHaveBeenCalled();
    f.handlers.get('before-destroy')!();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.handlers.size).toBe(0);
  });
  it('publishes the final bitmap only while the original camera owns the tile', async () => {
    const f = fixture();
    const first = f.render();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.post.mock.calls[0][0].tile).toEqual({ level: 17, x: 35, y: 62, column: 70 });
    const bitmap = { close: vi.fn() };
    f.reply({ bitmap });
    await first;
    expect(f.set).toHaveBeenCalledExactlyOnceWith(bitmap, 'imageBitmap');
    const stale = f.render();
    await vi.advanceTimersByTimeAsync(0);
    f.outdated.mockResolvedValue(true);
    f.reply({ bitmap });
    await stale;
    expect(bitmap.close).toHaveBeenCalledOnce();
    expect(f.set).toHaveBeenCalledOnce();
    const late = f.render();
    f.handlers.get('map-change-start')!();
    await late;
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.failure).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['timeout', 'error'])('releases pending tiles and falls back once on %s', async cause => {
    const f = fixture();
    const first = f.render(), second = f.render();
    await vi.advanceTimersByTimeAsync(0);
    if (cause === 'error') f.reply({ error: 'decode failed' });
    else await vi.advanceTimersByTimeAsync(30001);
    await Promise.all([first, second]);
    expect(f.set).not.toHaveBeenCalled();
    expect(f.viewer.__regularBackground).toBe(false);
    expect(f.failure).toHaveBeenCalledOnce();
    expect(f.stop).toHaveBeenCalledOnce();
    expect(f.handlers.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
