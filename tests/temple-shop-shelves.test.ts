import { beforeAll, expect, it } from 'vitest';
import Flatbush from 'flatbush';
import atlas from '../src/data/atlas.json';
import { generateHolyMountainShops } from '../lib/noita-telescope-vm/js/temple_generation.js';
import { updateSettings } from '../lib/noita-telescope-vm/js/settings.js';
import { hydrateBakedGeneration, serializeGenerationForBake } from '../src/telescope/baked-generation';
import { oldTempleSpellCrop, templeShopShelves } from '../src/telescope/temple-shop-shelves';
import { assignId } from '../src/telescope/poi-ids';
import { projectMarkerGroup, prepareMarkerBounds } from '../src/telescope/marker-projection';
import { MarkerRecords, restoreMarkers } from '../src/telescope/marker-records';
import { legacyBakedMarkerData } from '../src/telescope/legacy-baked-markers';
import { sharedMarker } from '../src/telescope/shared-marker';
import type { POI } from '../src/telescope/telescope-adapter';

const seed = 1783089203;
beforeAll(() => updateSettings({}));

function shops(pw: number, mode = 'normal', ng = 0, extraShopItems = 0, worldSeed = seed) {
  return generateHolyMountainShops(worldSeed, ng, pw, { extraShopItems }, mode) as POI[];
}

it('adds one shelf per upper spell and leaves the Daily inventory and wand shops untouched', () => {
  const poisByPW = { '0,0': shops(0), '-1,0': shops(-1), '1,0': shops(1) };
  const original = structuredClone(poisByPW);
  const shelves = templeShopShelves({ poisByPW });
  const expected = [
    [-331, 1395], [-331, 2931], [-331, 6515], [-331, 10611], [-36171, 1395],
    [35509, 2931], [35509, 4979], [35509, 8563], [35509, 10611],
  ].flatMap(([x, y]) => [0, 26, 53, 79, 106].map(dx => [x + dx - 8, y - 22]));
  expect(shelves.map(s => [s.x, s.y])).toEqual(expected);
  expect(shelves.every(s => s.key === 'temple/shop_second_row' && s.width === 16 && s.height === 6)).toBe(true);
  expect(poisByPW).toEqual(original);
});

it('follows Nightmare, NG+, and extra slots in the final shop, excluding ordinary biome shops', () => {
  const rows = (pois: POI[]) => templeShopShelves({ poisByPW: { '0,0': pois } });
  expect(rows(shops(1, 'nightmare')).filter(s => s.x === 32429).map(s => s.y)).toEqual([1373, 3933, 6493, 10589]);
  expect(rows(shops(-1, 'normal', 1)).filter(s => s.x === -33107).map(s => s.y)).toEqual([1373, 2909, 6493, 10589]);
  const final = shops(0, 'normal', 0, 2, 786433191).find(p => p.type === 'holy_mountain_shop' && p.x > 0)!;
  expect(rows([final]).map(s => [s.x, s.y])).toEqual([2253, 2272, 2291, 2310, 2328, 2347, 2366].map(x => [x, 13144]));
  expect(rows([{ ...final, type: 'shop' }, { ...final, items: [] }])).toEqual([]);
});

it('preserves both Daily card rows at their settled positions through the marker cache and links', async () => {
  // Jan 25, 2025 developer build, Daily 1783089203. At age 1 the rows
  // were at 1365 and 1395. Ages 20 through 151 gave the positions below.
  const shop = shops(0).find(p => p.type === 'holy_mountain_shop')!;
  assignId(shop, 'pw_0_0', 7633);
  const original = structuredClone(shop), origins = new WeakMap<POI, POI>();
  const items = await projectMarkerGroup([shop], 0, 35, atlas, false, undefined, origins);
  expect(items.map(m => [m.osdX, m.osdY])).toEqual(
    [-331, -304, -278, -251, -225].flatMap(x => [[x, 1372], [x, 1405]]));
  expect(shop).toEqual(original);
  const records = new MarkerRecords();
  records.append(items, 0, 0, [shop], origins);
  const bounds = await prepareMarkerBounds(items, atlas);
  const packed = records.finish([['0,0', 1]], bounds);
  const restored = await restoreMarkers(structuredClone(packed), [['0,0', [shop]]], () => undefined);
  expect(restored.items).toEqual(items);
  const index = Flatbush.from(bounds.data);
  for (const [i, marker] of items.entries()) {
    expect(sharedMarker(restored, original.items[i].id)).toEqual(marker);
    const x = marker.osdX - bounds.originX, y = marker.osdY - 9 - bounds.originY;
    expect(index.search(x, y, x, y)).toEqual([i]);
    expect(oldTempleSpellCrop(marker.poi)).toEqual({
      x: Math.round(original.items[i].x), y: original.items[i].y - 9, w: 20, h: 20,
    });
  }
  const data = { ...bounds, index, atlas, items: restored.items };
  expect(legacyBakedMarkerData(data, {}, {}, {}, [1])?.items).toEqual(items);
  expect(legacyBakedMarkerData(data, {}, {}, {}, [0])).toBeNull();
  const loose = await projectMarkerGroup([{ ...shop, type: 'shop' }], 0, 35, atlas, false);
  expect(loose.map(m => m.poi)).toEqual(shop.items);
  expect(loose.some(m => oldTempleSpellCrop(m.poi))).toBe(false);
});

it('matches the developer build in the final shop with positive fractional X', async () => {
  const boss = shops(0, 'normal', 0, 0, 786433191).find(p => p.type === 'holy_mountain_shop' && p.x === 2261)!;
  const items = await projectMarkerGroup([boss], 0, 35, atlas, true);
  expect(items.map(m => [m.osdX, m.osdY])).toEqual(
    [2261, 2287, 2313, 2340, 2366].flatMap(x => [[x, 13143], [x, 13176]]));
});

it('repairs both older Daily formats and restores all six visible shelf rows', () => {
  const slice = (pw: number, templeShelvesBaked?: boolean, templeCardsSettled = templeShelvesBaked) => ({
    seed, version: 1, ngPlus: 0, isNGP: false, worldCenter: 35, worldSize: 70,
    biomeDataW: 70, biomeDataH: 48, biomeDataPixels: Buffer.alloc(70 * 48 * 4).toString('base64'),
    parallelWorlds: [pw], templeShelvesBaked, templeCardsSettled,
    poisByPW: { [pw + ',0']: shops(pw) }, pixelScenesByPW: {},
  });
  const mixed = hydrateBakedGeneration([slice(0, true), slice(-1), slice(1, true)]);
  const missing = templeShopShelves(mixed, true);
  expect(missing).toHaveLength(5);
  expect(missing.every(s => s.x < -35000 && s.y + s.height === 1395 - 16)).toBe(true);
  expect(serializeGenerationForBake(mixed)!.templeShelvesBaked).toBeUndefined();
  const early = hydrateBakedGeneration([slice(0, true, false)]);
  expect(templeShopShelves(early, true)).toHaveLength(20);
  expect(serializeGenerationForBake(early)!.templeCardsSettled).toBeUndefined();
  const complete = hydrateBakedGeneration([slice(0, true), slice(-1, true), slice(1, true)]);
  expect(templeShopShelves(complete, true)).toEqual([]);
  expect(serializeGenerationForBake(complete)!.templeShelvesBaked).toBe(true);
  expect(serializeGenerationForBake(complete)!.templeCardsSettled).toBe(true);
  expect(templeShopShelves(complete)).toHaveLength(45);
});
