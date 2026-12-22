import { afterEach, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { addBakedDZIsToOSD, clipPriorBosses, type BakedDziPlacement } from '../src/telescope/baked-dzi-loader';
import { creatureArchive, decodeCreatureTiles } from '../src/telescope/legacy-creature-tiles';
import catalog from '../src/telescope/legacy-creatures/index.json';

const hash = '19daad55382b15327d9f8e9cefbeec3b847787559aeb5f07be7124ceaa68336d';
const archive = catalog[hash];
const source = { dimensions: { x: 35840, y: 73728 }, maxLevel: 17, tileOverlap: 2,
  getLevelScale: (level: number) => 2 ** (level - 17), getTileWidth: () => 512, getTileHeight: () => 512 };
const placement = (): BakedDziPlacement => ({
  pw: 0, x: -17920, y: -31744, width: 35840, bust: 'archive', dziUrl: 'old.dzi',
  publication: JSON.stringify(['normal', 0, 491315506, 'middle', 'map.dzi', archive.renderId, 'archive']),
  tileIndex: { width: 35840, height: 73728, sha256: hash, tileSize: 512, url: 'old.index' },
});
const packed = (file: string) => readFileSync('src/telescope/legacy-creatures/' + file);
const decode = (file: string) => decodeCreatureTiles(Uint8Array.from(gunzipSync(packed(file))).buffer);
const draw = () => createCanvas(516, 516).getContext('2d') as unknown as CanvasRenderingContext2D;
const rgba = (ctx: CanvasRenderingContext2D, x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data];

afterEach(() => vi.unstubAllGlobals());

it('selects only the exact render and tile index, independent of Daily promotion', () => {
  const p = placement();
  expect(creatureArchive(p)).toBeTruthy();
  expect(creatureArchive({ ...p, dziUrl: 'previous.dzi' })).toEqual(creatureArchive(p));
  expect(creatureArchive({ ...p, publication: 'different' })).toBeUndefined();
  expect(creatureArchive({ ...p, tileIndex: { ...p.tileIndex!, sha256: 'other' } })).toBeUndefined();
  expect(creatureArchive({ ...p, width: 32000 })).toBeUndefined();
  expect(creatureArchive({ ...p, pvt: 1 })).toBeUndefined();
  for (const entry of Object.values(catalog)) expect(decode(entry.file)).toBeDefined();
  expect(() => decodeCreatureTiles(new Uint32Array([1, 0, 5, 1]).buffer)).toThrow();
});

it('restores the wall behind the Wraith and preserves overlapping artwork', () => {
  const repair = decode(archive.file), ctx = draw();
  for (let level = 17; level >= 11; level--) {
    const scale = 2 ** (17 - level);
    expect(repair.affected(level, Math.floor(17644 / scale / 512), Math.floor(42530 / scale / 512))).toBe(true);
  }
  // Public tile 17/34_83, including its two-pixel overlap. The raised
  // Wraith previously covered both the background and the brick ledge.
  ctx.fillStyle = '#bf9b9b';
  ctx.fillRect(238, 36, 1, 4);
  ctx.fillStyle = '#00ffff';
  ctx.fillRect(238, 39, 1, 1);
  repair.apply(17, 34, 83, ctx);
  expect(rgba(ctx,238,36)).toEqual([32,26,20,255]);
  expect(rgba(ctx,238,38)).toEqual([105,97,70,255]);
  expect(rgba(ctx,238,39)).toEqual([0,255,255,255]);
  repair.apply(17, 34, 83, ctx);
  expect(rgba(ctx,238,38)).toEqual([105,97,70,255]);
});

it('restores the partially covered bottom edge of Turso on a fractional spawn', () => {
  const ctx = draw(), repair = decode(archive.file);
  const x = -2555 + 17920 - 30 * 512 + 2, y = 8814 + 31744 - 79 * 512 + 2;
  // Measured edge row from published tile 17/30_79.
  for (let i = 0; i < 9; i++) {
    ctx.fillStyle = i === 4 ? '#4b3a53' : i === 2 || i === 6 ? '#74627c' : '#644b6f';
    ctx.fillRect(x + i, y, 1, 1);
  }
  repair.apply(17, 30, 79, ctx);
  for (let i = 0; i < 9; i++) expect(rgba(ctx, x + i, y)).toEqual([35,40,27,255]);
});

it.each([true, false])('repairs only affected tiles with markers first = %s', async markersFirst => {
  const p = placement(), item = { source: { ...source } };
  const markers = [{ pw: 0, osdX: -276, osdY: 10786, w: 24, h: 36, spriteKey: 'enemy:wraith',
    poi: { type: 'entity', entity: 'wraith', x: -276, y: 10786 } }];
  const tile = { level: 17, x: 34, y: 83 }, unrelated = { level: 17, x: 3, y: 2 };
  const addHandler = vi.fn(), requestTileInvalidateEvent = vi.fn();
  const viewer = {
    addHandler, world: { requestTileInvalidateEvent },
    tileCache: { getLoadedTilesFor: () => markersFirst ? [] : [tile, unrelated] },
    addTiledImage: ({ success }: { success: (event: unknown) => void }) => success({ item }),
  };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(Uint8Array.from(packed(archive.file)))));
  if (markersFirst) clipPriorBosses([p], markers);
  addBakedDZIsToOSD(viewer, [p]);
  if (!markersFirst) clipPriorBosses([p], markers);
  await vi.waitFor(() => expect(addHandler).toHaveBeenCalledTimes(1));
  expect(requestTileInvalidateEvent).toHaveBeenCalledTimes(markersFirst ? 0 : 1);
  if (!markersFirst) expect(requestTileInvalidateEvent.mock.calls[0][0]).toEqual([tile]);
  const ctx = draw(), getData = vi.fn(() => ctx), setData = vi.fn();
  const invalidate = addHandler.mock.calls[0][1];
  const event = { tiledImage: item, tile, getData, setData, outdated: () => false };
  await invalidate({ ...event, tile: unrelated });
  expect(getData).not.toHaveBeenCalled();
  await invalidate(event);
  expect(setData).toHaveBeenCalledWith(ctx, 'context2d');
});
