import { beforeAll, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
import JSZip from 'jszip';
import atlas from '../src/data/atlas.json';
import { reconcileScaleStones, scaleStones } from '../src/telescope/scale-stones';
import { addBakedDZIsToOSD } from '../src/telescope/baked-dzi-loader';

const { PNG } = createRequire(import.meta.url)('pngjs');
type Raster = { width: number; height: number; data: Buffer };
let zip: JSZip;
let sheet: Raster;
beforeAll(async () => {
  zip = await JSZip.loadAsync(readFileSync(new URL('../public/data.zip', import.meta.url)));
  sheet = PNG.sync.read(readFileSync(new URL('../public/assets/spritesheet.png', import.meta.url)));
});
const source = async (file: string): Promise<Raster> => PNG.sync.read(await zip.file(file)!.async('nodebuffer'));
function sprite(key: keyof typeof atlas): Raster {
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
    expect(image.data.filter((_, i) => i % 4 === 3)).toEqual(normal.data.filter((_, i) => i % 4 === 3));
    expect(pixel(image, 20, 30)).toEqual(shadow);
    expect(pixel(image, 17, 0)).toEqual(highlight);
  }
});

it('preserves each gold denomination’s shape and uses the native inventory art for the aggregate chest reward', async () => {
  for (const [entity, shape] of [['', '01'], ['_10', '6px'], ['_50', '9px'], ['_200', '12px'], ['_1000', '20px']]) {
    const image = sprite(`item:goldnugget${entity}` as keyof typeof atlas);
    const normal = await source(`data/items_gfx/goldnugget_${shape}.png`);
    expect(image.width).toBe(normal.width);
    expect(image.height).toBe(normal.height);
    expect(image.data.filter((_, i) => i % 4 === 3)).toEqual(normal.data.filter((_, i) => i % 4 === 3));
    for (let i = 0; i < image.data.length; i += 4) {
      if (image.data[i + 3]) expect(image.data[i] > image.data[i + 1] && image.data[i + 1] > image.data[i + 2]).toBe(true);
    }
    expect(atlas[`enemy:goldnugget${entity}` as keyof typeof atlas]).toEqual(atlas[`item:goldnugget${entity}` as keyof typeof atlas]);
  }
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

it('cuts exactly the two stale alpha masks from a legacy DZI, preserving every neighboring pixel', async () => {
  const mask = await source('data/items_gfx/normals_orb_40_noise.png');
  const ctx = createCanvas(150, 52).getContext('2d');
  const item = { source: {}, getContentSize: () => ({ x: 150, y: 52 }),
    setCroppingPolygons(polygons: { x: number; y: number }[][]) {
      ctx.beginPath();
      for (const [first, ...rest] of polygons) {
        ctx.moveTo(first.x, first.y);
        for (const p of rest) ctx.lineTo(p.x, p.y);
        ctx.closePath();
      }
      ctx.clip();
      ctx.fillRect(0, 0, 150, 52);
    } };
  const worldX = 12986, worldY = -18;
  addBakedDZIsToOSD({ addTiledImage: (options: any) => options.success({ item }) },
    [{ pw: 0, x: worldX, y: worldY, width: 150, dziUrl: 'https://example.com/map.dzi', bust: 'old', legacyScaleStones: true }]);
  const pixels = ctx.getImageData(0, 0, 150, 52).data;
  const expected = Buffer.alloc(150 * 52, 255);
  for (const anchor of [13030, 13090]) for (let y = 0; y < 40; y++) for (let x = 0; x < 40; x++) {
    if (pixel(mask, x, y)[3]) expected[(8 - 20 - worldY + y) * 150 + anchor - 20 - worldX + x] = 0;
  }
  expect(Buffer.from(pixels.filter((_, i) => i % 4 === 3))).toEqual(expected);
});
