import Flatbush from 'flatbush';
import { beforeAll, expect, it } from 'vitest';
import { updateSettings } from '../lib/noita-telescope-vm/js/settings.js';
import { generateHolyMountainShops } from '../lib/noita-telescope-vm/js/temple_generation.js';
import atlas from '../src/data/atlas.json';
import { hydrateBakedGeneration, serializeGenerationForBake } from '../src/telescope/baked-generation';
import { legacyBakedMarkerData } from '../src/telescope/legacy-baked-markers';
import { prepareMarkerBounds, projectMarkerGroup } from '../src/telescope/marker-projection';
import { MarkerRecords, restoreMarkers } from '../src/telescope/marker-records';
import { assignId } from '../src/telescope/poi-ids';
import { sharedMarker } from '../src/telescope/shared-marker';
import type { POI } from '../src/telescope/telescope-adapter';
import { oldShopWandCrop, WAND_POSITION_VERSION } from '../src/telescope/wand-position';

const seed = 1783089203;
beforeAll(() => updateSettings({}));

function shops(pw: number, mode = 'normal', ng = 0) {
  return (generateHolyMountainShops(seed, ng, pw, {}, mode) as POI[])
    .filter(p => p.type === 'holy_mountain_shop' && p.items[0].type === 'wand');
}

it.each([
  { y: 4979, sprites: ['0800', '0654', '0859', '0374', '0487'], tops: [4968, 4968, 4969, 4970, 4969] },
  { y: 13166, sprites: ['0511', '0363', '0706', '0188', '0475'], tops: [13154, 13154, 13149, 13148, 13152] },
])('matches the neutral hover at the Daily shop at Y=$y, preserving click targets and shared IDs', async ({ y, sprites, tops }) => {
  // Developer build Jan 25, 2025. Entity rotation was -pi/2 and all
  // five grips oscillated together around the same Y over 151 frames.
  const shop = shops(0).find(s => s.y === y)!;
  assignId(shop, 'pw_0_0', 7701);
  const before = structuredClone(shop), origins = new WeakMap<POI, POI>();
  const items = await projectMarkerGroup([shop], 0, 35, atlas, false, undefined, origins);
  expect(items.map(m => m.spriteKey)).toEqual(sprites.map(s => 'wand:wand_' + s));
  expect(items.map(m => m.osdY - m.h / 2)).toEqual(tops);
  expect(shop).toEqual(before);

  const bounds = await prepareMarkerBounds(items, atlas), index = Flatbush.from(bounds.data);
  const records = new MarkerRecords();
  records.append(items, 0, 0, [shop], origins);
  const cached = await restoreMarkers(structuredClone(records.finish([['0,0', 1]], bounds)), [['0,0', [shop]]], () => undefined);
  expect(cached.items).toEqual(items);
  for (const [i, marker] of cached.items.entries()) {
    expect(sharedMarker(cached, before.items[i].id)).toEqual(marker);
    expect(marker.poi.y).toBe(y);
    const x = marker.osdX - bounds.originX, top = tops[i] - bounds.originY;
    expect(index.search(x, top, x, top + marker.h)).toEqual([i]);
  }
  const data = { ...bounds, items, index, atlas };
  const old = legacyBakedMarkerData(data)!;
  expect(old.items).toEqual(items.slice(2));
  for (const item of old.items) expect(oldShopWandCrop(item)).toEqual({
    x: item.poi.x, y: y - 5, w: item.w + 2, h: item.h + 2,
  });
  expect(legacyBakedMarkerData(data, {}, {}, {}, [], { 0: WAND_POSITION_VERSION })).toBeNull();
});

it('keeps the grip at spawn in parallel worlds and both alternative layouts', async () => {
  for (const [pw, mode, level] of [[1, 'normal', 0], [-1, 'nightmare', 0], [0, 'normal', 1]] as const) {
    const items = await projectMarkerGroup(shops(pw, mode, level), pw, level || mode === 'nightmare' ? 32 : 35, atlas, true);
    expect(items.length).toBeGreaterThan(0);
    for (const m of items) expect(m.osdY + m.h / 2 - m.poi.grip.x).toBe(m.poi.y);
  }
});

it('leaves special wands, loadout and boss reward poses alone and distinguishes pedestal repairs', async () => {
  const wand = { type: 'wand', x: 123, y: 456, sprite: 'wand_0188', grip: { x: 3, y: 4 } };
  const items = await projectMarkerGroup([
    wand, { type: 'wand_altar', x: 123, y: 456, items: [wand] },
    { ...wand, isTaikasauva: true }, { ...wand, sprite: 'custom/chainsaw' }, { ...wand, grip: undefined },
    { type: 'starting_loadout', x: 123, y: 456, items: [wand] },
    { type: 'boss_meat', x: 123, y: 456, items: [wand] },
  ], 0, 35, atlas, false);
  const wands = items.filter(m => m.poi.type === 'wand');
  expect(wands.map(m => m.osdY)).toEqual([448.5, 448.5, 451, 451, 451, 400, 501]);
  expect(wands.filter(m => m.poi.wandPositionSource === 'world')).toHaveLength(2);
  expect(wands.every(m => oldShopWandCrop(m) === undefined)).toBe(true);
  const { data, ...bounds } = await prepareMarkerBounds(wands, atlas);
  expect(legacyBakedMarkerData({ ...bounds, atlas, items: wands, index: Flatbush.from(data) })).toBeNull();
});

it('retains the publication revision per world without upgrading older Daily pixels', () => {
  const slice = (pw: number, wandPositionVersion?: number) => ({
    seed, version: 1, ngPlus: 0, isNGP: false, worldCenter: 35, worldSize: 70, biomeDataW: 70, biomeDataH: 48,
    biomeDataPixels: Buffer.alloc(70 * 48 * 4).toString('base64'), parallelWorlds: [pw], wandPositionVersion,
    poisByPW: { [pw + ',0']: shops(pw) }, pixelScenesByPW: {},
  });
  const mixed = hydrateBakedGeneration([slice(0), slice(1, WAND_POSITION_VERSION)]);
  expect(mixed.bakedWandPositionVersionByPW).toEqual({ 0: 0, 1: WAND_POSITION_VERSION });
  expect(serializeGenerationForBake(mixed)!.wandPositionVersion).toBeUndefined();
  const current = hydrateBakedGeneration([slice(0, WAND_POSITION_VERSION)]);
  expect(serializeGenerationForBake(current)!.wandPositionVersion).toBe(WAND_POSITION_VERSION);
});
