// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import Flatbush from 'flatbush';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { getZip, type AssetCatalog } from '../src/data-archive';
import atlas from '../src/data/atlas.json';
import { createReportInventorySnapshot, reportInventoryCount } from '../src/report-inventory';
import { addBakedDZIsToOSD, clipPriorBosses } from '../src/telescope/baked-dzi-loader';
import { hydrateBakedGeneration, serializeGenerationForBake } from '../src/telescope/baked-generation';
import { completeBossPOIs } from '../src/telescope/boss-pois';
import { legacyBakedMarkerData } from '../src/telescope/legacy-baked-markers';
import { projectMarkerGroup } from '../src/telescope/marker-projection';
import { decodePngToRgba } from '../src/telescope/png-decode';
import { assignId } from '../src/telescope/poi-ids';
import { getAllPOIsFlat } from '../src/telescope/poi-inventory';
import { sharedMarker } from '../src/telescope/shared-marker';
import { readWandFrame } from '../src/telescope/wand-frame';

vi.mock('../src/data-archive', () => ({ getZip: vi.fn() }));

const sprite = 'custom/chainsaw';
const room = new Uint32Array(70 * 48);
room[30 * 70 + 48] = 0xff796620;
const world = { worldCenter: 35, worldSize: 70, scenes: [], biomeData: { pixels: room } };
const standalone = {
  type: 'wand', sprite, biome: 'meatroom', x: 6912, y: 8448,
  deck_capacity: 1, mana_max: '800 - 900', mana_charge_speed: '200 - 300',
  always_casts: ['RECOIL_DAMPER', 'BLOODLUST', 'CHAINSAW'], cards: [],
};

it.each([-1, 0, 1])('keeps one Saha boss drop in world %i with its deck, stats and both shared links', async pw => {
  const x = standalone.x + pw * 70 * 512;
  const input = [{ ...standalone, x }];
  const pois = completeBossPOIs(input, { ...world, pw });
  pois.forEach((p, i) => assignId(p, `pw_${pw}_0`, i));
  expect(completeBossPOIs(pois, { ...world, pw })).toEqual(pois);
  const flat = getAllPOIsFlat({ poisByPW: { [pw + ',0']: pois } });
  expect(flat.map(p => p.type)).toEqual(['boss_meat', 'wand']);
  expect(flat[0].id).toBe(`d-pw_${pw}_0_boss_meat_${x + 3}_8448_1`);
  expect(flat[0].rewards).toHaveLength(1);
  expect(flat.filter(p => p.sprite === sprite)).toEqual([expect.objectContaining({
    isBossReward: true, parentType: 'boss_meat', always_casts: standalone.always_casts,
    deck_capacity: 1, mana_max: '800 - 900', mana_charge_speed: '200 - 300',
  })]);
  const items = await projectMarkerGroup(pois, pw, 35, atlas, false);
  expect(items).toHaveLength(2);
  const wands = items.filter(m => m.spriteKey === 'wand:' + sprite);
  expect(wands).toHaveLength(1);
  expect(wands[0]).toMatchObject({ osdX: x + 3, osdY: 8493, w: 6, h: 14 });
  expect(sharedMarker({ items }, `d-d-pw_${pw}_0_boss_meat_${x + 3}_8448_11922_item_wand_0_0_0`)).toBe(wands[0]);
  expect(sharedMarker({ items }, `d-pw_${pw}_0_wand_${x}_8448_7729`)).toBe(wands[0]);
  expect(pois[0].bakedLooseWand).toBeUndefined();
  expect(input).toEqual([{ ...standalone, x }]);
});

it('only merges the standalone drop when that room has a matching owner', () => {
  const unrelated = { ...standalone, x: 12, y: 34 };
  expect(completeBossPOIs([unrelated], { ...world, pw: 0 })).toContain(unrelated);
  expect(completeBossPOIs([standalone], { ...world, pw: 0, biomeData: { pixels: new Uint32Array(70 * 48) } }))
    .toEqual([standalone]);
});

it('removes the baked extra sprite while preserving a published reward ID across reloads', async () => {
  const id = 'd-d-pw_0_0_boss_meat_6915_8448_11922_item_wand_0_0_0';
  const bake = serializeGenerationForBake({
    ...world, seed: 1783089203, ngPlus: 0, isNGP: false, parallelWorlds: [0], tileLayers: [],
    pixelScenesByPW: { '0,0': [] }, poisByPW: { '0,0': [] },
  })!;
  bake.creatureSpritesVersion = 5;
  bake.poisByPW['0,0'] = [standalone, { type: 'boss_meat', x: 6915, y: 8448, items: [{ type: 'wand', sprite, id }] }];
  bake.reportInventory = createReportInventorySnapshot(bake.seed, getAllPOIsFlat(bake), [0]);
  const result = hydrateBakedGeneration([bake], true);
  // Fixed loot is excluded from both kinds of report count. The valid
  // V3 snapshot must agree with a fresh count after the records merge.
  expect(reportInventoryCount(bake.reportInventory, [0], 'spells', standalone.always_casts)).toBe(0);
  expect(result.reportInventory).toEqual(bake.reportInventory);
  expect(createReportInventorySnapshot(bake.seed, getAllPOIsFlat(result), [0])).toEqual(bake.reportInventory);
  const items = await projectMarkerGroup(result.poisByPW['0,0'], 0, 35, atlas, false);
  const index = new Flatbush(items.length);
  for (const m of items) index.add(m.osdX, m.osdY, m.osdX + m.w, m.osdY + m.h);
  index.finish();
  const data = { items, atlas, index, originX: 0, originY: 0, bboxWidth: 10000, bboxHeight: 10000 };
  expect(items.map(m => m.poi.id)).toContain(id);
  expect(legacyBakedMarkerData(data, undefined, undefined, result.bakedCreatureSpritesVersionByPW)).toBeNull();
  const placement = { pw: 0, x: 0, y: 0, width: 10000, bust: 'archive', dziUrl: 'old.dzi' };
  const setCroppingPolygons = vi.fn();
  const item = { source: {}, setCroppingPolygons, getContentSize: () => ({ x: 10000, y: 10000 }) };
  addBakedDZIsToOSD({ addTiledImage: ({ success }: any) => success({ item }) }, [placement]);
  clipPriorBosses([placement], [], result.poisByPW);
  expect(setCroppingPolygons.mock.calls[0][0][1]).toEqual([
    { x: 6903, y: 8437 }, { x: 6903, y: 8457 }, { x: 6915, y: 8457 }, { x: 6915, y: 8437 },
  ]);
  expect(hydrateBakedGeneration([serializeGenerationForBake(result)!]).poisByPW).toEqual(result.poisByPW);
  expect(bake.poisByPW['0,0']).toHaveLength(2);
});

it('matches every pixel of the XML first frame in the original PNG and the rotated marker sheet', async () => {
  const zip = await JSZip.loadAsync(readFileSync('public/data.zip'));
  vi.mocked(getZip).mockResolvedValue(zip as unknown as AssetCatalog);
  const source = decodePngToRgba(await zip.file('data/items_gfx/wands/custom/chainsaw.png')!.async('arraybuffer'));
  const sheet = decodePngToRgba(Uint8Array.from(readFileSync('public/assets/spritesheet.png')).buffer);
  const entry = atlas['wand:custom/chainsaw'];
  expect(entry).toMatchObject({ w: 6, h: 14, fc: 2 });
  const frame = await readWandFrame(sprite);
  expect(frame).toMatchObject({ width: 14, height: 6 });
  for (let y = 0; y < 6; y++) for (let x = 0; x < 14; x++) {
    const a = 4 * ((y + 1) * source.width + x);
    const b = 4 * (y * 14 + x);
    const c = 4 * ((entry.y + 13 - x) * sheet.width + entry.x + y);
    expect(frame!.data.slice(b, b + 4)).toEqual(source.data.slice(a, a + 4));
    expect(sheet.data.slice(c, c + 4)).toEqual(source.data.slice(a, a + 4));
  }
  for (const alias of ['chainsaw', sprite + '.png', 'data/items_gfx/wands/custom/chainsaw.xml'])
    expect(await readWandFrame(alias)).toEqual(frame);
});
