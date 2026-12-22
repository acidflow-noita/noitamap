import { expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import Flatbush from 'flatbush';
import { addBakedDZIsToOSD, clipPriorBosses, type BakedDziPlacement } from '../src/telescope/baked-dzi-loader';
import { legacyBakedMarkerData } from '../src/telescope/legacy-baked-markers';
import { createCreatureTileRepair, creatureBodies } from '../src/telescope/legacy-creature-tiles';

const source = { dimensions: { x: 64, y: 48 }, tileOverlap: 2,
  getLevelScale: (level: number) => 2 ** (level - 6), getTileWidth: () => 16, getTileHeight: () => 16 };
const placement = (): BakedDziPlacement => ({ pw: 0, x: -100, y: 200, width: 64, bust: 'archive', dziUrl: 'old.dzi' });

function repairs() {
  const items = [0, 1].map(pw => ({ pw, osdX: -84.4, osdY: 215.6, w: 9, h: 14, spriteKey: 'enemy:tentacler',
    poi: { type: 'entity', entity: 'tentacler', x: -84.4, y: 215.6 } }));
  const atlas = { 'enemy:tentacler': { x: 0, y: 0, w: 9, h: 14, ox: 4, oy: 12,
    multipart: 'AA==', multipartVersion: 3, priorBody: btoa(String.fromCharCode(2, 2, 0, 0, 4, 0, 1, 1, 3, 1, 1)) } };
  const input = { items, atlas, index: new Flatbush(2), originX: -100, originY: 200, bboxWidth: 64, bboxHeight: 48 };
  expect(legacyBakedMarkerData(input, {}, {}, { 0: 3, 1: 3 })).toBeNull();
  const selected = legacyBakedMarkerData(input, {}, {}, { 0: 2, 1: 3 })!;
  expect(selected.items).toEqual([items[0]]);
  return selected.items;
}

function draw() {
  const ctx = createCanvas(20, 20).getContext('2d');
  ctx.fillStyle = '#f80';
  ctx.fillRect(0, 0, 20, 20);
  return ctx as unknown as CanvasRenderingContext2D;
}

it('clips just the old footprint across both sides of overlapping DZI tiles', () => {
  const bodies = creatureBodies(repairs(), 0);
  const repair = createCreatureTileRepair(source, placement(), bodies);
  for (const col of [0, 1]) for (const row of [0, 1]) {
    expect(repair.affected(6, col, row)).toBe(true);
    const ctx = draw();
    repair.apply(6, col, row, ctx);
    const x = col ? 0 : 14, y = row ? 0 : 14;
    const image = ctx.getImageData(x, y, 4, 3);
    expect([...image.data].filter((_, i) => i % 4 === 3))
      .toEqual([0, 0, 0, 0, 0, 255, 255, 0, 255, 255, 255, 255]);
  }
  expect(repair.affected(6, 2, 0)).toBe(false);
  expect(creatureBodies(repairs(), 1)).toHaveLength(0);
});

it.each([true, false])('repairs cached or newly decoded tiles with markers first = %s', async markersFirst => {
  const p = placement(), markers = repairs(), item = { source: { ...source } };
  const tile = { level: 6, x: 1, y: 1 }, unrelated = { level: 6, x: 3, y: 2 };
  const addHandler = vi.fn(), requestTileInvalidateEvent = vi.fn();
  const viewer = {
    addHandler, world: { requestTileInvalidateEvent },
    tileCache: { getLoadedTilesFor: () => markersFirst ? [] : [tile, unrelated] },
    addTiledImage: ({ success }: { success: (event: { item: unknown }) => void }) => success({ item }),
  };
  if (markersFirst) clipPriorBosses([p], markers);
  addBakedDZIsToOSD(viewer, [p]);
  if (!markersFirst) clipPriorBosses([p], markers);
  expect(addHandler).toHaveBeenCalledTimes(1);
  expect(requestTileInvalidateEvent).toHaveBeenCalledTimes(markersFirst ? 0 : 1);
  if (!markersFirst) expect(requestTileInvalidateEvent.mock.calls[0][0]).toEqual([tile]);
  const ctx = draw(), getData = vi.fn(() => ctx), setData = vi.fn();
  const invalidate = addHandler.mock.calls[0][1];
  const event = { tiledImage: item, tile, getData, setData, outdated: () => false };
  await invalidate({ ...event, tile: unrelated });
  expect(getData).not.toHaveBeenCalled();
  await invalidate(event);
  expect(setData).toHaveBeenCalledWith(ctx, 'context2d');
  expect(ctx.getImageData(0, 0, 1, 1).data[3]).toBe(0);
});
