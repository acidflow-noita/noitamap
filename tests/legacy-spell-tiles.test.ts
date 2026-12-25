import { readFileSync } from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, expect, it, vi } from 'vitest';
import { loadCreatureTiles } from '../src/telescope/legacy-creature-tiles';
import { decodeSpellTiles } from '../src/telescope/legacy-spell-tiles';
import catalog from '../src/telescope/legacy-creatures/index.json';

afterEach(() => vi.unstubAllGlobals());

it.each([
  { hash: '21fc13f0e58cb69800ce124e40e01b4676f095e0e04fe06ef3031cb49c3f0c21', plane: 'sky',
    column: 36, row: 20, destination: 20, u: 415, v: 266, end: 380,
    old: '#ffe799', restored: [0, 0, 0, 0], ground: '#00000000', landed: [90, 35, 35, 255] },
  { hash: 'fb6a346d5e2730301eed8bedc1cb730e5861640e4a97d68a681abf2c5017beaa', plane: 'hell',
    column: 27, row: 116, destination: 119, u: 355, v: 424, end: 492,
    old: '#714b33', restored: [20, 10, 10, 255], ground: '#040000', landed: [113, 75, 51, 255] },
] as const)('restores the original pixels and moves the $plane card even across tiles', async sample => {
  const { hash, plane, column, row, destination, u, v, end } = sample;
  const { x, width, file, renderId } = catalog[hash];
  const source = { dimensions: { x: width, y: 73728 }, maxLevel: 17, tileOverlap: 2,
    getTileWidth: () => 512, getTileHeight: () => 512 };
  const placement = { pw: 0, x, y: -31744, width, bust: 'archive', dziUrl: 'map.dzi',
    publication: JSON.stringify([renderId]),
    tileIndex: { width, height: 73728, sha256: hash, tileSize: 512, url: 'index' } };
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    const name = url.split('/').pop()!.split('?')[0];
    requests.push(name);
    const path = 'src/telescope/legacy-creatures/' + (name === file ? '' : 'spells/');
    return new Response(Uint8Array.from(readFileSync(path + name)));
  });
  expect(loadCreatureTiles(source, { ...placement, publication: '"new"' })).toBeUndefined();
  const repair = (await loadCreatureTiles(source, placement))!;
  const ctx = createCanvas(516, 516).getContext('2d') as unknown as CanvasRenderingContext2D;
  const at = (y: number) => [...ctx.getImageData(u, y, 1, 1).data];
  await repair.apply(17, 30, 62, ctx); // Surface
  await repair.apply(12, column >> 5, row >> 5, ctx); // Overview
  expect(requests).toEqual([file]);
  ctx.clearRect(0, 0, 516, 516);
  ctx.fillStyle = sample.old;
  ctx.fillRect(u, v, 1, 1);
  ctx.fillStyle = '#00ffff'; // A different marker covers the next pixel.
  ctx.fillRect(u, v + 1, 1, 1);
  expect(repair.affected(17, column, row)).toBe(true);
  await repair.apply(17, column, row, ctx);
  expect(at(v)).toEqual(sample.restored);
  expect(at(v + 1)).toEqual([0, 255, 255, 255]);
  if (destination !== row) ctx.clearRect(0, 0, 516, 516);
  ctx.fillStyle = sample.ground;
  ctx.fillRect(u, end, 1, 1);
  for (let repeat = 0; repeat < 2; repeat++) {
    await repair.apply(17, column, destination, ctx);
    expect(at(end)).toEqual(sample.landed);
  }
  expect(requests.filter(path => path !== file && path !== 'cards.bin')).toEqual([hash.slice(0, 12) + '-' + plane + '.bin']);
});

it('rejects truncated spell blocks before painting', () => {
  expect(() => decodeSpellTiles(new Uint32Array([0, 9, 1, 0]), new Uint32Array())).toThrow(/spell block/);
});
