import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import Flatbush from 'flatbush';
import data from '../src/data/atlas.json';
import { getSpriteKey, projectMarkerGroup, touchesMarker, prepareMarkerBounds, type AtlasEntry } from '../src/telescope/marker-projection';
import { legacyBakedMarkerData } from '../src/telescope/legacy-baked-markers';
import { oldBossCrop } from '../src/telescope/legacy-boss-crops';
import { CREATURE_SPRITES_VERSION } from '../src/telescope/baked-generation';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const { multipartCreatures, monkArmEmitters } = require('../build_scripts/multipart-creatures.cjs');
const { roomPose } = require('../build_scripts/boss-rooms.cjs');
const atlas: Record<string, AtlasEntry> = data;
const sheet = PNG.sync.read(readFileSync('public/assets/spritesheet.png'));
const zip = JSZip.loadAsync(readFileSync('public/data.zip'));
async function image(path: string) { return PNG.sync.read(await (await zip).file(path)!.async('nodebuffer')); }

it('reproduces the composed native frames and their hit masks from the checked-in game archive', async () => {
  const frames = await multipartCreatures(await zip);
  const expected = Object.keys(atlas).filter(k => atlas[k].multipart && !atlas[k].trap);
  expect(frames.map((f: {key:string}) => f.key).sort()).toEqual(expected.sort());
  expect(expected.filter(key => !key.includes('/'))).toHaveLength(46);
  for (const frame of frames) {
    const a = atlas[frame.key];
    expect([a.w,a.h,a.ox,a.oy,a.multipart], frame.key).toEqual(
      [frame.width,frame.height,frame.xmlData.offset_x,frame.xmlData.offset_y,frame.multipart]);
    for (let y = 0; y < a.h; y++) {
      const row = 4 * (a.x + (a.y+y)*sheet.width);
      if (!sheet.data.subarray(row,row+a.w*4).equals(frame.data.subarray(y*a.w*4,(y+1)*a.w*4)))
        throw Error('stale frame ' + frame.key);
    }
  }
});

it('shows helmeted Mestarien mestari at spawn and clears the damaged head from older Daily tiles', async () => {
  const poi = { type: 'boss_wizard', x: 12573, y: 15178, id: 'd-pw_0_0_boss_wizard_12573_15178_11925',
    items: [{ id: 'drop', type: 'item', item: 'spell', spell: 'RESET' }] };
  const items = await projectMarkerGroup([poi, { type: 'item', item: 'book', x: poi.x, y: poi.y + 52 },
    { type: 'item', item: 'heart', x: -52681.504259586334, y: -83.25 }], 0, 35, atlas, false);
  const [marker] = items;
  expect(marker.spriteKey).toBe('enemy:boss_wizard');
  expect(getSpriteKey({ ...poi, type: 'entity', entity: 'boss_wizard' }, atlas)).toBe(marker.spriteKey);
  const frame = atlas['enemy:boss_wizard'];
  expect([frame.w, frame.h, frame.ox, frame.oy]).toEqual([80, 72, 40, 56]);
  const crop = oldBossCrop(marker)!;
  // All four native stand frames use the same hotspot and binary alpha.
  // wizard_nullify.lua enables the damaged head only once the helmet is gone.
  const [hand, helmet, body, head] = await Promise.all(['hand', 'helmet', 'body', 'head'].map(
    name => image('data/entities/animals/boss_wizard/wizard_' + name + '.png')));
  for (let y = 0; y < frame.h; y++) for (let x = 0; x < frame.w; x++) {
    const pixel = (part: typeof hand) => part.data.readUInt32BE((y * part.width + x) * 4);
    const front = [hand, helmet, body].find(part => pixel(part) & 255);
    const actual = sheet.data.readUInt32BE(((frame.y + y) * sheet.width + frame.x + x) * 4);
    if (actual !== (front ? pixel(front) : 0)) throw Error('Wrong wizard spawn pixel at ' + [x, y]);
    if (front || (pixel(head) & 255)) {
      expect(Math.abs(poi.x + x - frame.ox! - crop.x)).toBeLessThan(crop.w / 2);
      expect(Math.abs(poi.y + y - frame.oy! - crop.y)).toBeLessThan(crop.h / 2);
    }
  }
  expect(touchesMarker(marker, atlas, poi.x + 2, poi.y - 53)).toBe(true);
  expect(touchesMarker(marker, atlas, poi.x + 15, poi.y - 41)).toBe(false);
  const { data, ...bounds } = await prepareMarkerBounds(items, atlas);
  const input = { ...bounds, items, atlas, index: Flatbush.from(data) };
  const repair = legacyBakedMarkerData(input, {}, {}, { 0: 5 })!;
  expect(repair.items).toEqual([marker]);
  expect(repair.originX).toBe(Math.floor(input.originX));
  expect(repair.originY).toBe(Math.floor(input.originY));
  const x = poi.x - frame.ox! - repair.originX, y = poi.y - frame.oy! - repair.originY;
  expect(repair.index.search(x, y, x, y)).toEqual([0]);
  expect(repair.index.search(x - .1, y - .1, x - .1, y - .1)).toEqual([]);
  expect(legacyBakedMarkerData(input, {}, {}, { 0: 6 })).toBeNull();
  expect(CREATURE_SPRITES_VERSION).toBeGreaterThanOrEqual(frame.multipartVersion!);
});

it.each([
  ['boss_centipede',10,160], ['boss_robot',12,160], ['boss_meat',12,80], ['boss_limbs',8,80],
] as const)('fits %s to the game room on both sides without crossing the terrain', async (id, count, length) => {
  const room = await roomPose(id, image, count, length);
  expect(room.feet).toHaveLength(count);
  expect(room.feet.filter((p:number[]) => p[2] < 0)).toHaveLength(count / 2);
  for (const [kx, ky, x, y] of room.feet) {
    expect(Math.hypot(kx,ky)).toBeLessThanOrEqual(length / 2 + .01);
    expect(Math.hypot(kx-x,ky-y)).toBeLessThanOrEqual(length / 2 + .01);
    expect(room.hidden(x,y)).toBe(false);
    expect(room.hidden(x,y+1)).toBe(true);
  }
  const a = atlas['enemy:'+id];
  if (!room.pedestal) for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) {
    if (sheet.data[((a.y+y)*sheet.width+a.x+x)*4+3] && room.hidden(x-a.ox!,y-a.oy!))
      throw Error('opaque terrain intersection '+[id,x,y]);
  }
});

it('anchors the whole dragon to its head and ignores transparent corners', async () => {
  const poi = {type:'dragon',x:120,y:500};
  const [dragon] = await projectMarkerGroup([poi],0,35,atlas,false);
  expect(getSpriteKey(poi,atlas)).toBe('enemy:boss_dragon');
  const a = atlas['enemy:boss_dragon'];
  const bounds = await prepareMarkerBounds([dragon],atlas);
  const index = Flatbush.from(bounds.data);
  const x = poi.x - a.ox! - bounds.originX + a.w - 1, y = poi.y - a.oy! - bounds.originY + a.h - 1;
  expect(index.search(x,y,x,y)).toEqual([0]);
  expect(touchesMarker(dragon,atlas,poi.x,poi.y)).toBe(true);
  expect(touchesMarker(dragon,atlas,poi.x + a.w - a.ox! - 1,poi.y - 9)).toBe(false);
});

it.each(['boss_pit', 'parallel_tentacles'])('keeps the %s eye centered and the extended tentacles selectable', async entity => {
  const x = 3872, y = 1024;
  const poi = entity === 'boss_pit' ? { type: entity, x, y } : { type: 'entity', entity, x, y };
  const [marker] = await projectMarkerGroup([poi], 0, 35, atlas, false);
  const frame = atlas['enemy:' + entity];
  expect([frame.ox, frame.oy, frame.w, frame.h]).toEqual([22.5, 24.5, 45, 85]);
  for (let y = 43; y < 60; y++) for (let x = 16; x <= 28; x++) {
    expect(sheet.data[((frame.y + y) * sheet.width + frame.x + x) * 4 + 3]).toBe(255);
  }
  expect(touchesMarker(marker, atlas, x, y + 53)).toBe(true);
  expect(touchesMarker(marker, atlas, x + 20, y + 53)).toBe(false);
  const bounds = await prepareMarkerBounds([marker], atlas);
  const index = Flatbush.from(bounds.data);
  const u = x - bounds.originX, v = y + 53 - bounds.originY;
  expect(index.search(u,v,u,v)).toEqual([0]);
});

it('replaces the old Pit Boss and its drops on earlier bakes without erasing other markers', async () => {
  const items = await projectMarkerGroup([
    { type: 'item', item: 'heart', x: 3700, y: 1150 },
    { type: 'item', item: 'heart', x: 3400, y: 900 },
    { type: 'boss_pit', x: 3872, y: 1024, linkPosition: { x: 3750, y: 1100 }, items: [
      { id: 'wand', type: 'wand', sprite: 'handgun', x: 3848, y: 1024 },
      { id: 'reward', type: 'item', item: 'heart', x: 3872, y: 1084 },
    ] },
  ], 0, 35, atlas, false);
  expect(items).toHaveLength(5);
  expect(items[3].osdY - items[3].h / 2 - 20).toBeGreaterThan(items[2].osdY + 60);
  const { data, ...bounds } = await prepareMarkerBounds(items, atlas);
  const input = { ...bounds, items, atlas, index: Flatbush.from(data) };
  const crop = oldBossCrop(items[2])!;
  for (const [x, y] of [[3750,1100], [3799,1149], [3686,1145], [3790,1210]]) {
    expect(Math.abs(x - crop.x)).toBeLessThanOrEqual(crop.w / 2);
    expect(Math.abs(y - crop.y)).toBeLessThanOrEqual(crop.h / 2);
  }
  for (const rev of [0, 1]) {
    const repair = legacyBakedMarkerData(input, undefined, undefined, { 0: rev });
    expect(repair?.items).toEqual([items[0], ...items.slice(2)]);
  }
  expect(legacyBakedMarkerData(input, undefined, undefined, { 0: 2 })).toBeNull();
});

it('holds the old foot line for hanging tentacles and lifts the laser shooter clear of shelves', () => {
  const lifted = Object.entries(atlas).filter(([, frame]) => frame.priorBody);
  expect(lifted).toHaveLength(14);
  for (const [key, frame] of lifted) {
    const [ox, oy, ...runs] = Buffer.from(frame.priorBody!, 'base64');
    expect(runs.length % 3).toBe(0);
    const alpha = (x: number, y: number) =>
      sheet.data[4 * ((y + frame.y) * sheet.width + x + frame.x) + 3];
    let oldPixels = 0, newPixels = 0, last = -Infinity;
    for (let i = 0; i < runs.length; i += 3) {
      const [x, y, width] = runs.slice(i, i + 3);
      for (let u = x; u < x + width; u++)
        if (!alpha(u - ox + frame.ox!, y)) throw Error('lost original pixel on ' + key);
      oldPixels += width;
    }
    for (let y = 0; y < frame.h; y++) for (let x = 0; x < frame.w; x++) {
      if (alpha(x, y)) { newPixels++; last = y - frame.oy!; }
    }
    expect(newPixels, key).toBeGreaterThan(oldPixels);
    if (key === 'enemy:wraith_glowing' || key === 'enemy:wraith_storm') {
      // Daily 491315506, (1214,11536). The engraved platform begins at 11531.
      expect(11536 + last, key).toBe(11530);
    } else {
      expect(last, key).toBe(key === 'enemy:lasershooter' || key === 'enemy:wraith' ? 0 : runs.at(-2)! - oy);
    }
  }
  expect(atlas['enemy:tentacles'].multipart).toBeUndefined();
  expect(atlas['enemy:tentacles_test'].multipart).toBeUndefined();
});

it('reproduces the three native monk_arm_fx emitters on both hands', async () => {
  // OnWorldPostUpdate frame 184 in the Vault. These coordinates are
  // relative to the body, including the live hand bob and rotation.
  const { NollaPrng } = await import('../lib/noita-telescope-vm/js/nolla_prng.js');
  const rng = new NollaPrng(0);
  for (const [id, side, x, y, expected] of [
    [547, 1, 19.129150390625, -17.4619140625, [[10.90259, -14.64258], [7.05029, -12.24121], [8.91821, -13.55371]]],
    [551, -1, -24.680419921875, -14.8525390625, [[-4.42798, -9.95215], [-1.32544, -8.78711], [2.06787, -7.20996]]],
  ] as const) {
    const points = monkArmEmitters(rng, 491315506, 184, id, side, -2559.4992675781, 9193, x, y);
    expect(points).toHaveLength(3);
    for (const [i, [u, v]] of expected.entries()) {
      expect(Math.hypot(points[i][0] - u, points[i][1] - v)).toBeLessThan(.002);
    }
  }
});

it('anchors both floating hands above Munkki and restores his card through either hand', async () => {
  const [marker] = await projectMarkerGroup([{ type: 'entity', entity: 'monk', x: 1931, y: 4513 }], 0, 35, atlas, false);
  const hand = await image('data/enemies_gfx/monk_hand.png');
  const frame = atlas['enemy:monk'];
  for (const side of [-1, 1]) {
    const left = frame.ox! + 15 * side - (side > 0 ? 6 : 8);
    const top = frame.oy! - 20 - 14;
    let painted = 0;
    for (let y = 0; y < 18; y++) for (let x = 0; x < 14; x++) {
      const src = 4 * (y * hand.width + (side > 0 ? x : 13 - x));
      if (!hand.data[src + 3]) continue;
      const dst = 4 * ((frame.y + top + y) * sheet.width + frame.x + left + x);
      expect(sheet.data.readUInt32BE(dst)).toBe(hand.data.readUInt32BE(src));
      painted++;
    }
    expect(painted).toBeGreaterThan(0);
    const sparks = new Set<number>();
    for (let y = -20; y <= -10; y++) for (let x = 4; x <= 15; x++) {
      const col = frame.x + frame.ox! + x * side - (side < 0 ? 1 : 0);
      const pixel = (frame.y + frame.oy! + y) * sheet.width + col;
      if ([0x96ff46ff, 0x70b23eff].includes(sheet.data.readUInt32BE(4 * pixel))) sparks.add(pixel);
    }
    expect(sparks.size).toBeGreaterThanOrEqual(5);
    for (const pixel of sparks) {
      expect(sparks.has(pixel + 1) || sparks.has(pixel + sheet.width)).toBe(false);
    }
    expect(touchesMarker(marker, atlas, marker.osdX + side * 15, marker.osdY - 26)).toBe(true);
  }
  expect(touchesMarker(marker, atlas, marker.osdX, marker.osdY - 31)).toBe(false);
  const { data, ...bounds } = await prepareMarkerBounds([marker], atlas);
  const input = { ...bounds, items: [marker], atlas, index: Flatbush.from(data) };
  expect(legacyBakedMarkerData(input, undefined, undefined, { 0: 3 })?.items).toEqual([marker]);
  expect(legacyBakedMarkerData(input, undefined, undefined, { 0: 4 })).toBeNull();
  expect(getSpriteKey({ type: 'boss_ghost', x: 0, y: 0 }, atlas)).toBe('enemy:boss_ghost');
});

it('adds tentacles to older bakes without repeating the Pit Boss repair on revision 2', async () => {
  const items = await projectMarkerGroup([
    { type: 'boss_pit', x: 3872, y: 1024 },
    ...['tentacler', 'tentacler_small', 'lasershooter', 'minipit', 'boss_centipede_minion'].map((entity, i) =>
      ({ type: 'entity', entity, x: i * 80, y: 300 })),
  ], 0, 35, atlas, false);
  const { data, ...bounds } = await prepareMarkerBounds(items, atlas);
  const input = { ...bounds, items, atlas, index: Flatbush.from(data) };
  expect(legacyBakedMarkerData(input, undefined, undefined, { 0: 2 })?.items).toEqual(items.slice(1));
  expect(legacyBakedMarkerData(input, undefined, undefined, { 0: 3 })).toBeNull();
});

it('repairs a prior Daily once per world and keeps its drops visible above the boss',async()=>{
  const items=await projectMarkerGroup([{type:'pyramid_boss',x:9984,y:-768,items:[
    {id:'reward',type:'item',item:'heart',x:9984,y:-768},
  ]}],0,35,atlas,false);
  expect(items).toHaveLength(2);
  const input={items,atlas,index:new Flatbush(2),originX:0,originY:-900,bboxWidth:11000,bboxHeight:1000};
  expect(legacyBakedMarkerData(input,undefined,undefined,{0:0})?.items).toEqual(items);
  expect(legacyBakedMarkerData(input,undefined,undefined,{0:1})).toBeNull();
});

it('keeps the native Daily Heart Mage visible when the old pyramid body is cut out', async () => {
  // Seed 491315506. The director gives Telescope the group coordinate, then
  // selects the individual creature position. A separate game run verified both.
  const mage = {type: 'entity', entity: 'wizard_hearty', x: 9969.00145459, y: -778.99854541,
    id: 'd-d-pw_0_0_enemies_9965_-783_4363_item_entity_9969_-779_0'};
  const items = await projectMarkerGroup([
    {type:'enemies', x:9965, y:-783, biome:'pyramid', items:[mage]},
    {type:'item', item:'heart', x:9700, y:-800},
    {type:'pyramid_boss', x:9984, y:-768},
  ], 0, 35, atlas, false);
  const { data, ...bounds } = await prepareMarkerBounds(items, atlas);
  const input = { ...bounds, items, atlas, index: Flatbush.from(data) };
  const old = legacyBakedMarkerData(input);
  expect(old?.items).toEqual([items[0], items[2]]);
  expect(old?.items[0].poi.id).toBe(mage.id);
  expect(touchesMarker(items[0], atlas, 9969, -783, 1)).toBe(true);
  expect(touchesMarker(items[0], atlas, 9985, -765, 1)).toBe(false);
  expect(legacyBakedMarkerData(input, undefined, undefined, {0:1})).toBeNull();
  expect(input.items).toHaveLength(3);
});
