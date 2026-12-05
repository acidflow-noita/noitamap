import { beforeAll, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
import JSZip from 'jszip';
import atlasJson from '../src/data/atlas.json';
import type { AtlasEntry, MarkerItem } from '../src/telescope/poi-spatial-index';
import { shadePhysicsShape } from '../src/telescope/physics-shape.js';

import { reconcileScaleStones, scaleStones } from '../src/telescope/scale-stones';
import { addBakedDZIsToOSD, clipLegacyStatueNuggets, type BakedDziPlacement } from '../src/telescope/baked-dzi-loader';

const atlas: Record<string, AtlasEntry> = atlasJson;
const { PNG } = createRequire(import.meta.url)('pngjs');
type Raster = { width: number; height: number; data: Buffer };
let zip: JSZip;
let sheet: Raster;
beforeAll(async () => {
  zip = await JSZip.loadAsync(readFileSync(new URL('../public/data.zip', import.meta.url)));
  sheet = PNG.sync.read(readFileSync(new URL('../public/assets/spritesheet.png', import.meta.url)));
});
const source = async (file: string): Promise<Raster> => PNG.sync.read(await zip.file(file)!.async('nodebuffer'));
function sprite(key: string): Raster {
  const { x, y, w, h } = atlas[key];
  const data = Buffer.alloc(w * h * 4);
  for (let row = 0; row < h; row++) {
    const start = ((y + row) * sheet.width + x) * 4;
    sheet.data.copy(data, row * w * 4, start, start + w * 4);
  }
  return { width: w, height: h, data };
}
function pixel(image: Raster, x: number, y: number) {
  const offset = (y * image.width + x) * 4;
  return [...image.data.subarray(offset, offset + 4)];
}

it('shades the same physics mask with both game materials, including the shadows measured in the Regular DZI', async () => {
  const normal = await source('data/items_gfx/normals_orb_40_noise.png');
  for (const [key, shadow, highlight] of [
    ['enemy:physics_sun_rock', [76, 59, 23, 255], [248, 194, 76, 255]],
    ['enemy:physics_darksun_rock', [9, 21, 30, 255], [29, 70, 99, 255]],
  ] as const) {
    const image = sprite(key);
    const originalKey = atlas[key].physics!.source;
    expect(sprite(originalKey).data).toEqual(normal.data);
    expect(image.data.filter((_, i) => i % 4 === 3)).toEqual(normal.data.filter((_, i) => i % 4 === 3));
    expect(pixel(image, 20, 30)).toEqual(shadow);
    expect(pixel(image, 17, 0)).toEqual(highlight);
  }
});

const rewardDir = 'entities/animals/boss_centipede/rewards/';
const pickups = [
  ['', 'items_gfx/goldnugget_01'],
  ['_10', 'items_gfx/goldnugget_6px'],
  ['_50', 'items_gfx/goldnugget_9px'],
  ['_200', 'items_gfx/goldnugget_12px'],
  ['_1000', 'items_gfx/goldnugget_20px'],
  ['_10000', 'items_gfx/easter/golden_idol'],
  ['_200000', 'items_gfx/easter/golden_idol_big'],
  ['_x', rewardDir + 'gold_reward_sprite'],
];

function expectPhysics(id: string, file: string, material: string, normalMapped: boolean) {
  const entry = atlas['enemy:' + id];
  expect(atlas['item:' + id], id).toEqual(entry);
  expect(entry.physics, id).toEqual({ source: 'physics-source:' + file, material, normalMapped });
  return sprite('item:' + id);
}

it('renders every nugget, both idols and the statue pickup from the original pixels and entity material', async () => {
  const checked: string[] = [];
  for (const [suffix, file] of pickups) {
    const original = await source('data/' + file + '.png');
    const raw = sprite('physics-source:' + file);
    expect(raw, file).toEqual({ width: original.width, height: original.height, data: original.data });
    const id = 'goldnugget' + suffix;
    const normalMapped = suffix !== '_10000';
    const gold = expectPhysics(id, file, normalMapped ? 'gold_box2d' : 'metal_prop', normalMapped);
    expect(gold.width).toBe(raw.width);
    expect(gold.height).toBe(raw.height);
    expect(gold.data).toEqual(normalMapped ? Buffer.from(shadePhysicsShape(raw, [255, 199, 78]).data) : original.data);
    checked.push(id);
    if (file.startsWith('items_gfx/')) expect(atlas['item:' + file.slice('items_gfx/'.length)]).toEqual(atlas['item:' + id]);
    if (suffix) {
      const bloody = expectPhysics('bloodmoney' + suffix, file, 'bloodgold_box2d', true);
      expect(bloody.data).toEqual(Buffer.from(shadePhysicsShape(raw, [255, 78, 78]).data));
      expect(bloody.data.equals(gold.data)).toBe(false);
      checked.push('bloodmoney' + suffix);
    }
    expect(raw.data).toEqual(original.data);
  }
  const ids = Object.keys(zip.files).filter(file => /^data\/entities\/items\/pickup\/(?:goldnugget|bloodmoney)[^/]*\.xml$/.test(file))
    .map(file => file.split('/').pop()!.slice(0, -4));
  expect(checked.sort()).toEqual(ids.sort());
  expect(pixel(sprite('item:goldnugget_200000'), 12, 15)).toEqual([202, 158, 62, 255]);
  expect(pixel(sprite('item:bloodmoney_200000'), 12, 15)).toEqual([202, 62, 62, 255]);
});

it('keeps the full painted Minä and all ending rewards, including wide single-frame images', async () => {
  const files = zip.file(new RegExp('^data/' + rewardDir + '[^/]+\\.xml$'));
  expect(files).toHaveLength(14);
  for (const { name } of files) {
    const id = name.slice(('data/' + rewardDir).length, -4);
    const file = rewardDir + (id === 'gold_reward' ? 'gold_reward_sprite' : id);
    const original = await source('data/' + file + '.png');
    const painted = expectPhysics(id, file, ['giant_dollar', 'reward_peace'].includes(id) ? 'gold_b2' : 'metal_prop', false);
    expect(painted, id).toEqual({ width: original.width, height: original.height, data: original.data });
    expect(sprite('physics-source:' + file), id).toEqual(painted);
  }
  expect(sprite('item:gold_reward').data.equals(sprite('item:goldnugget_x').data)).toBe(false);
});

it('can reapply gold after another material from a single undamaged red-green source', () => {
  const shape = atlas['item:goldnugget_50'].physics!.source;
  const raw = sprite(shape);
  const before = Buffer.from(raw.data);
  expect(shape).toBe(atlas['item:bloodmoney_50'].physics!.source);
  expect(shape).toBe(atlas['enemy:sunstone'].physics!.source);
  const first = shadePhysicsShape(raw, [255, 199, 78]).data;
  const shifted = shadePhysicsShape(raw, [255, 78, 78]).data;
  expect(Buffer.from(first)).toEqual(sprite('item:goldnugget_50').data);
  expect(Buffer.from(shifted)).toEqual(sprite('item:bloodmoney_50').data);
  expect(shadePhysicsShape(raw, [255, 199, 78]).data).toEqual(first);
  expect(raw.data).toEqual(before);
  expect(raw.data.equals(Buffer.from(first))).toBe(false);
});

it('uses the native inventory art for an aggregate chest payout', async () => {
  const ui = await source('data/ui_gfx/items/goldnugget.png');
  const icon = sprite('item:goldnugget_icon');
  for (let y = 0; y < 6; y++) for (let x = 0; x < 6; x++) expect(pixel(icon, x, y)).toEqual(pixel(ui, x + 5, y + 5));
});

it('reconciles old stone positions to the settled centers while keeping shared links and POI order', async () => {
  const scene = { key: 'general/scale', x: 12900, y: -130 };
  const sourceScene = await source('data/biome_impl/overworld/scale.png');
  expect(pixel(sourceScene, 64, 109)).toEqual([0x31, 0xd0, 0xb4, 255]);
  expect(pixel(sourceScene, 255, 108)).toEqual([0xad, 0xd0, 0xb4, 255]);
  const placed = scaleStones([scene]);
  expect(placed.map(p => [p.x, p.y])).toEqual([[12966, -15], [13155, -15]]);
  expect(scaleStones([{ ...scene, key: 'general/scale_old' }])).toEqual([]);
  const legacy = placed.map((p, i) => ({ ...p, x: 13030 + i * 60, y: 8 }));
  const old = { poisByPW: { '0,0': legacy }, pixelScenesByPW: { '0,0': [{ ...scene, name: 'scale', width: 320, height: 240, imgElement: new Uint8Array() }] } };
  const result = reconcileScaleStones(old);
  expect(result.poisByPW['0,0']).toEqual(placed.map((p, i) => ({ ...p, id: `d-pw_0_0_item_${legacy[i].x}_8_${i}` })));
  expect(reconcileScaleStones(result)).toBe(result);
});

function legacyTile(width: number, height: number) {
  const ctx = createCanvas(width, height).getContext('2d');
  const item = { source: { dimensions: { x: width, y: height }, maxLevel: 0, tileOverlap: 2,
    getLevelScale: () => 1, getTileWidth: () => 512, getTileHeight: () => 512 } };
  const tile = { level: 0, x: 0, y: 0 };
  let invalidate: ((event: any) => Promise<void>) | undefined;
  let pending: Promise<void>;
  async function paint() {
    ctx.fillRect(0, 0, width, height);
    await invalidate?.({ tile, tiledImage: item, getData: async () => ctx, setData: async () => {}, outdated: () => false });
  }
  return { viewer: {
    addTiledImage: (options: any) => options.success({ item }),
    addHandler: (name: string, callback: typeof invalidate) => { expect(name).toBe('tile-invalidated'); invalidate = callback; },
    tileCache: { getLoadedTilesFor: () => [tile] }, world: { requestTileInvalidateEvent: () => (pending = paint()) },
  }, paint, alpha: async () => {
    await pending;
    return Buffer.from(ctx.getImageData(0, 0, width, height).data.filter((_, i) => i % 4 === 3));
  } };
}

it.each(['tiles first', 'markers first'])('clears the old 12px nugget under the 20px statue (%s)', async order => {
  const terrain = legacyTile(40, 25);
  const placement: BakedDziPlacement = { pw: 1, x: 100, y: 100, width: 40, dziUrl: 'old.dzi', bust: 'old', legacyStatueCenters: [] };
  const marker = (spriteKey: string, pw: number, x: number): MarkerItem => ({
    spriteKey, pw, poi: { type: 'entity', x, y: 112 }, osdX: x, osdY: 112, w: 20, h: 20 });
  const markers = [marker('enemy:goldnugget_x', 1, 120), marker('enemy:bloodmoney_x', 1, 120),
    marker('enemy:bloodmoney_x', 0, 108), marker('item:goldnugget_x', 1, 133)];
  if (order === 'markers first') clipLegacyStatueNuggets([placement], markers);
  addBakedDZIsToOSD(terrain.viewer, [placement]);
  await terrain.paint();
  if (order === 'tiles first') clipLegacyStatueNuggets([placement], markers);
  const expected = Buffer.alloc(40 * 25, 255);
  const old = await source('data/items_gfx/goldnugget_12px.png');
  for (let y = 0; y < 12; y++) for (let x = 0; x < 12; x++) {
    if (pixel(old, x, y)[3]) expected[(6 + y) * 40 + 14 + x] = 0;
  }
  expect(await terrain.alpha()).toEqual(expected);
  const current = legacyTile(40, 25);
  const newPlacement = { ...placement, legacyStatueCenters: undefined };
  addBakedDZIsToOSD(current.viewer, [newPlacement]);
  clipLegacyStatueNuggets([newPlacement], markers);
  await current.paint();
  expect(await current.alpha()).toEqual(Buffer.alloc(40 * 25, 255));
});

it('cuts exactly the two stale alpha masks from a legacy DZI, preserving every neighboring pixel', async () => {
  const mask = await source('data/items_gfx/normals_orb_40_noise.png');
  const terrain = legacyTile(150, 52);
  const worldX = 12986, worldY = -18;
  addBakedDZIsToOSD(terrain.viewer,
    [{ pw: 0, x: worldX, y: worldY, width: 150, dziUrl: 'https://example.com/map.dzi', bust: 'old', legacyScaleStones: true }]);
  await terrain.paint();
  const expected = Buffer.alloc(150 * 52, 255);
  for (const anchor of [13030, 13090]) for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) {
    if (pixel(mask, x, y)[3]) expected[(8 - 20 - worldY + y) * 150 + anchor - 20 - worldX + x] = 0;
  }
  expect(await terrain.alpha()).toEqual(expected);
});
