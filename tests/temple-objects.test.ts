import { readFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
import JSZip from 'jszip';
import Flatbush from 'flatbush';
import atlas from '../src/data/atlas.json';
import { generateHolyMountainShops } from '../lib/noita-telescope-vm/js/temple_generation.js';
import { updateSettings } from '../lib/noita-telescope-vm/js/settings.js';
import { decodePngToRgba } from '../src/telescope/png-decode';
import { legacyBakedMarkerData } from '../src/telescope/legacy-baked-markers';
import { oldPacifistChestCrop, withTempleObjects } from '../src/telescope/temple-objects';
import { hydrateBakedGeneration, serializeGenerationForBake } from '../src/telescope/baked-generation';
import { assignId } from '../src/telescope/poi-ids';
import { projectMarkerGroup, prepareMarkerBounds } from '../src/telescope/marker-projection';
import type { POI } from '../src/telescope/telescope-adapter';

const seed = 1783089203;
beforeAll(() => updateSettings({}));

function rooms(pw = 0, mode = 'normal', ng = 0) {
  return generateHolyMountainShops(seed, ng, pw, { extraShopItems: 0 }, mode) as POI[];
}

it('puts the chest bottom against the first solid row below the reward spawn', async () => {
  const zip = await JSZip.loadAsync(readFileSync('public/data.zip'));
  const altar = decodePngToRgba(await zip.file('data/biome_impl/temple/altar.png')!.async('arraybuffer'));
  const rgb = (y: number) => new DataView(altar.data.buffer).getUint32((y * altar.width + 434) * 4);
  expect(rgb(87)).toBe(0x420a3fff);
  expect(rgb(99)).toBe(0x000000ff);
  expect(rgb(100)).toBe(0x786c44ff);
  for (const pw of [-1, 0, 1]) {
    for (const [mode, ng, count] of [['normal', 0, 6], ['nightmare', 0, 4], ['normal', 1, 4]] as const) {
      const chests = rooms(pw, mode, ng).filter(p => p.type === 'pacifist_chest');
      const items = await projectMarkerGroup(chests, pw, 35, atlas, true);
      expect(items).toHaveLength(count);
      for (const item of items) {
        expect(item.osdX).toBe(item.poi.x);
        expect(item.osdY + item.h / 2).toBe(item.poi.y + 100 - 87);
      }
    }
  }
});

it('keeps the original reward link and roll, and clears only the floating chest from old Dailies', async () => {
  const reward = rooms().find(p => p.type === 'pacifist_chest' && p.y === 6491)!;
  assignId(reward, 'pw_0_0', 7696);
  const original = structuredClone(reward);
  const items = await projectMarkerGroup([reward, { type: 'chest', x: 80, y: 6491 }], 0, 35, atlas, false);
  const [chest, ordinary] = items;
  expect(chest.poi).toEqual(original);
  expect(chest.poi.id).toBe('d-pw_0_0_pacifist_chest_-78_6491_7696');
  expect(chest.osdY).toBe(6497.5);
  expect(ordinary.osdY).toBe(6488);
  expect(oldPacifistChestCrop(chest)).toEqual({ x: -78, y: 6488, w: 20, h: 15 });
  expect(oldPacifistChestCrop(ordinary)).toBeUndefined();
  const bounds = await prepareMarkerBounds(items, atlas);
  const data = { ...bounds, items, atlas, index: Flatbush.from(bounds.data) };
  expect(legacyBakedMarkerData(data)?.items).toEqual([chest]);
  expect(legacyBakedMarkerData(data, {}, {}, {}, [], {}, { 0: 1 })).toBeNull();
});

it('restores each occupied altar once, including parallel worlds and the different final room', () => {
  for (const [mode, ng, count] of [['normal', 0, 6], ['nightmare', 0, 4], ['normal', 1, 4]] as const) {
    const groups = { '-1,0': rooms(-1, mode, ng), '0,0': rooms(0, mode, ng),
      '1,0': rooms(1, mode, ng), '0,1': rooms(0, mode, ng) };
    const original = structuredClone(groups);
    const once = withTempleObjects({ poisByPW: groups });
    expect(groups).toEqual(original);
    expect(withTempleObjects(once)).toEqual(once);
    for (const key of Object.keys(groups) as (keyof typeof groups)[]) {
      const fixed = once.poisByPW[key];
      expect(fixed.slice(0, groups[key].length)).toEqual(groups[key]);
      const additions = fixed.slice(groups[key].length);
      if (key === '0,1') {
        expect(additions).toHaveLength(0);
        continue;
      }
      for (const item of ['full_heal', 'spell_refresh', 'perk_reroll'])
        expect(additions.filter(p => p.item === item)).toHaveLength(count + Number(key === '0,0'));
      for (const item of ['temple_statue_01', 'temple_statue_02'])
        expect(additions.filter(p => p.item === item)).toHaveLength(count);
    }
  }
});

it('projects the five missing objects at their supports and skips already baked worlds', async () => {
  const room = rooms().filter(p => p.y === 6491 || p.y === 6515);
  const world = (templeObjectVersion?: number) => hydrateBakedGeneration([{
    seed, version: 1, ngPlus: 0, isNGP: false, worldCenter: 35, worldSize: 70,
    biomeDataW: 70, biomeDataH: 48, biomeDataPixels: Buffer.alloc(70 * 48 * 4).toString('base64'),
    parallelWorlds: [0], templeObjectVersion, poisByPW: { '0,0': room }, pixelScenesByPW: {},
  }]);
  const old = world();
  const objects = old.poisByPW['0,0'].filter(p => p.templeObject);
  const items = await projectMarkerGroup(objects, 0, 35, atlas, true);
  expect(items.map(m => {
    const sprite = atlas[m.spriteKey as keyof typeof atlas] as { ox?: number; oy?: number };
    return [m.spriteKey, m.osdX - (sprite.ox ?? m.w / 2), m.osdY - (sprite.oy ?? m.h / 2)];
  })).toEqual([
    ['item:heart', -506, 6476], ['item:spell_refresh', -474, 6476],
    ['building:perk_reroll', 63, 6464], ['prop:temple_statue_01', -771, 6489],
    ['prop:temple_statue_02', 132, 6528],
  ]);
  const bounds = await prepareMarkerBounds(items, atlas);
  const data = { ...bounds, items, atlas, index: Flatbush.from(bounds.data) };
  const repair = (version?: number) => legacyBakedMarkerData(data, {}, {}, {}, [], {}, world(version).bakedTempleObjectVersionByPW);
  expect(repair()?.items).toEqual(items);
  expect(repair(1)?.items).toEqual(items);
  expect(repair(2)).toBeNull();
  expect(serializeGenerationForBake(old)!.templeObjectVersion).toBeUndefined();
  expect(serializeGenerationForBake(world(2))!.templeObjectVersion).toBe(2);
});
