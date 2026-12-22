import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import JSZip from 'jszip';
import Flatbush from 'flatbush';
import data from '../src/data/atlas.json';
import { getSpriteKey, projectMarkerGroup, touchesMarker, prepareMarkerBounds, type AtlasEntry } from '../src/telescope/marker-projection';
import { legacyBakedMarkerData } from '../src/telescope/legacy-baked-markers';

const require = createRequire(import.meta.url);
const { PNG } = require('pngjs');
const { multipartCreatures } = require('../build_scripts/multipart-creatures.cjs');
const { roomPose } = require('../build_scripts/boss-rooms.cjs');
const atlas: Record<string, AtlasEntry> = data;
const sheet = PNG.sync.read(readFileSync('public/assets/spritesheet.png'));
const zip = JSZip.loadAsync(readFileSync('public/data.zip'));
async function image(path: string) { return PNG.sync.read(await (await zip).file(path)!.async('nodebuffer')); }

it('reproduces the composed native frames and their hit masks from the checked-in game archive', async () => {
  const frames = await multipartCreatures(await zip);
  const expected = Object.keys(atlas).filter(k => atlas[k].multipart);
  expect(frames.map((f: {key:string}) => f.key).sort()).toEqual(expected.sort());
  expect(expected.filter(key => !key.includes('/'))).toHaveLength(22);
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
