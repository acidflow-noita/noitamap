import { readFileSync } from 'node:fs';
import { beforeAll, expect, it } from 'vitest';
import JSZip from 'jszip';
import atlas from '../src/data/atlas.json';
import { generateEyeRoom, generateEndShop, generateHourglassShop } from '../lib/noita-telescope-vm/js/misc_generation.js';
import { updateSettings } from '../lib/noita-telescope-vm/js/settings.js';
import { decodePngToRgba } from '../src/telescope/png-decode';
import { assignId } from '../src/telescope/poi-ids';
import { projectMarkerGroup, prepareMarkerBounds } from '../src/telescope/marker-projection';
import { MarkerRecords, restoreMarkers } from '../src/telescope/marker-records';
import { settledRoomSpell } from '../src/telescope/settled-spells';
import type { POI } from '../src/telescope/telescope-adapter';

const seed = 1783089203;
beforeAll(() => updateSettings({}));

it('rests all Eye Room cards on the actual curved mask in every world and preserves the roll and link', async () => {
  const zip = await JSZip.loadAsync(readFileSync('public/data.zip'));
  const mask = decodePngToRgba(await zip.file('data/biome_impl/snowcastle/hourglass_chamber.png')!.async('arraybuffer'));
  const cell = (x: number, y: number) => new DataView(mask.data.buffer).getUint32((y * mask.width + x) * 4);
  for (const pw of [-1, 0, 1]) {
    const room = generateEyeRoom(seed, 0, pw) as POI;
    assignId(room, 'pw_' + pw + '_0', 321);
    const original = structuredClone(room), origins = new WeakMap<POI, POI>();
    const items = await projectMarkerGroup([room], pw, 35, atlas, false, undefined, origins);
    expect(room).toEqual(original);
    expect(items.map(i => i.osdY)).toEqual([5394, 5414, 5429, 5441, 5441, 5429, 5413, 5393]);
    for (const [i, item] of items.entries()) {
      const x = item.osdX - pw * 35840 + 4096, y = item.osdY - 5120;
      expect(item.poi.id).toBe(original.items[i].id);
      expect(item.poi.spell).toBe(original.items[i].spell);
      expect(cell(x, original.items[i].y - 5120)).toBe(0x00ff00ff);
      expect(cell(x, y)).toBe(0x000042ff);
      expect(cell(x, y + 1)).toBe(0x404041ff);
    }
    const records = new MarkerRecords();
    records.append(items, 0, 0, [room], origins);
    const key = pw + ',0';
    const packed = records.finish([[key, 1]], await prepareMarkerBounds(items, atlas));
    const cached = await restoreMarkers(structuredClone(packed), [[key, [room]]], () => undefined);
    expect(cached.items).toEqual(items);
  }
});

it('uses the wood and brick shelf heights only for the matching rooms', async () => {
  const shop = generateHourglassShop(seed) as POI;
  const project = (room: POI) => projectMarkerGroup([room], 0, 35, atlas, true);
  expect((await project(shop)).map(m => m.osdY)).toEqual([5488, 5488, 5488, 5488]);
  for (const direction of [-1, 1]) {
    const end = generateEndShop(seed, 0, direction) as POI;
    expect((await project(end)).map(m => m.osdY)).toEqual(Array(6).fill(direction === 1 ? 24729 : -13801));
  }
  for (const biome of ['coalmine', 'excavationsite', 'snowcave', 'vault', 'crypt']) {
    const slots = await project({ ...shop, biome });
    expect(slots.map(m => m.osdY)).toEqual([5486, 5486, 5486, 5486]);
  }
  const card = shop.items[0];
  expect(settledRoomSpell({ ...shop, biome: 'unknown' }, card)).toBe(card);
  expect(settledRoomSpell({ ...shop, type: 'chest' }, card)).toBe(card);
  expect(settledRoomSpell({ ...shop, type: 'boss_pit' }, card)).toBe(card);
});

it('separates both rows of music spells and places Rainbow Trail on its cloud', async () => {
  const card = (x: number, y: number, spell: string) => ({ type: 'item', item: 'spell', spell, x, y });
  const tree = { type: 'shop', biome: 'mountain_tree', x: -1628, y: -736 };
  const flute = { type: 'shop', biome: 'ocarina', x: -9987, y: -6400 };
  const treeRow = (y: number) => [-1663,-1643,-1623,-1603,-1583].map(x =>
    settledRoomSpell(tree, card(x, y, 'KANTELE_A')).y);
  expect(treeRow(-760)).toEqual([-740,-739,-739,-741,-739]);
  expect(treeRow(-740)).toEqual([-712,-708,-707,-707,-712]);
  expect([-6466,-6418].map(y => settledRoomSpell(flute, card(-10055, y, 'OCARINA_A')).y)).toEqual([-6455,-6399]);
  const rainbow = { ...card(-14001, -2851, 'RAINBOW_TRAIL'), biome: 'lake' };
  const markers = await projectMarkerGroup([rainbow, { ...rainbow, biome: 'the_sky' }], 0, 35, atlas, false);
  expect(markers.map(m => m.osdY)).toEqual([-2808,-2851]);
  expect(rainbow.y).toBe(-2851);
});
