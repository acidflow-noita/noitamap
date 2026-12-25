import { beforeAll, expect, it } from 'vitest';
import { generateHolyMountainShops } from '../lib/noita-telescope-vm/js/temple_generation.js';
import { updateSettings } from '../lib/noita-telescope-vm/js/settings.js';
import { hydrateBakedGeneration, serializeGenerationForBake } from '../src/telescope/baked-generation';
import { templeShopShelves } from '../src/telescope/temple-shop-shelves';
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

it('repairs only older Daily slices and stops just above the already painted lower cards', () => {
  const slice = (pw: number, templeShelvesBaked?: boolean) => ({
    seed, version: 1, ngPlus: 0, isNGP: false, worldCenter: 35, worldSize: 70,
    biomeDataW: 70, biomeDataH: 48, biomeDataPixels: Buffer.alloc(70 * 48 * 4).toString('base64'),
    parallelWorlds: [pw], templeShelvesBaked, poisByPW: { [pw + ',0']: shops(pw) }, pixelScenesByPW: {},
  });
  const mixed = hydrateBakedGeneration([slice(0, true), slice(-1), slice(1, true)]);
  const missing = templeShopShelves(mixed, true);
  expect(missing).toHaveLength(5);
  expect(missing.every(s => s.x < -35000 && s.y + s.height === 1395 - 17)).toBe(true);
  expect(serializeGenerationForBake(mixed)!.templeShelvesBaked).toBeUndefined();
  const complete = hydrateBakedGeneration([slice(0, true), slice(-1, true), slice(1, true)]);
  expect(templeShopShelves(complete, true)).toEqual([]);
  expect(serializeGenerationForBake(complete)!.templeShelvesBaked).toBe(true);
  expect(templeShopShelves(complete)).toHaveLength(45);
});
