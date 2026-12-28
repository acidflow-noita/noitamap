import { readFileSync } from 'node:fs';
import { decode, encode } from 'fast-png';
import { expect, it } from 'vitest';
import { unpackMarkerAtlas } from '../src/telescope/marker-sheet';
import { packMarkerAtlas, packMarkerSheet, type MarkerAtlas } from '../build_scripts/marker-sheet';
import JSZip from 'jszip';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { decodePngToRgba } from '../src/telescope/png-decode';

it('keeps every numbered wand card identical to the original rotated PNG', async () => {
  const atlas: MarkerAtlas = JSON.parse(readFileSync('src/data/atlas.json', 'utf8'));
  const sheet = await loadImage(readFileSync('public/assets/spritesheet.png'));
  const archive = await JSZip.loadAsync(readFileSync('public/data.zip'));
  let count = 0;
  for (const [key, { x, y, w, h }] of Object.entries(atlas)) {
    if (!/^wand:wand_\d{4}$/.test(key)) continue;
    const source = archive.file('data/items_gfx/wands/' + key.slice(5) + '.png');
    expect(source, key).toBeTruthy();
    const image = decodePngToRgba(await source!.async('arraybuffer'));
    expect([w, h], key).toEqual([image.height, image.width]);
    // Exercise the actual native-size crop. The PNG decoder and canvas
    // both clear unused RGB in fully transparent pixels.
    const ctx = createCanvas(w, h).getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(sheet, x, y, w, h, 0, 0, w, h);
    const card = ctx.getImageData(0, 0, w, h).data;
    for (let row = 0; row < h; row++) for (let col = 0; col < w; col++) {
      const a = (row * w + col) * 4;
      const b = (col * h + h - row - 1) * 4;
      for (let c = 0; c < 4; c++) if (card[a + c] !== image.data[b + c])
        throw Error(`Mismatched card ${key} at ${col},${row}`);
      if (card[a + 3] !== 0 && card[a + 3] !== 255)
        throw Error('Review translucent card ' + key);
    }
    count++;
  }
  expect(count).toBe(1001);
}, 15000);

it('retains every atlas key, animation field and RGBA channel while compacting the runtime sheet', () => {
  const atlas: MarkerAtlas = JSON.parse(readFileSync('src/data/atlas.json', 'utf8'));
  const bytes = readFileSync('public/assets/spritesheet.png');
  const original = decode(bytes);
  const packed = packMarkerSheet(bytes, atlas)!;
  const image = decode(packed.sheet);
  expect(packed.sheet.length).toBeLessThan(bytes.length);
  expect(Math.max(image.width, image.height)).toBeLessThanOrEqual(2048);
  expect(image.channels).toBe(4);
  expect(image.data.length).toBeLessThan(original.data.length);
  expect(Object.keys(packed.atlas)).toEqual(Object.keys(atlas));
  const before = Buffer.from(original.data), after = Buffer.from(image.data);
  for (const [key, rect] of Object.entries(atlas)) {
    const target = packed.atlas[key];
    expect({ ...target, x: rect.x, y: rect.y }, key).toStrictEqual(rect);
    for (let j = 0; j < rect.h; j++) {
      const a = 4 * (rect.x + (rect.y + j) * original.width);
      const b = 4 * (target.x + (target.y + j) * image.width);
      if (!before.subarray(a, a + 4 * rect.w).equals(after.subarray(b, b + 4 * rect.w)))
        throw Error('Changed sprite pixels for ' + key + ' row ' + j);
    }
  }
});

it('keeps a smaller source sheet and rejects invalid frame bounds', () => {
  const bytes = Buffer.from(encode({ data: new Uint8Array(16), width: 2, height: 2, channels: 4, depth: 8 }));
  const rect = { x: 0, y: 0, w: 2, h: 2 };
  expect(packMarkerSheet(bytes, { tiny: rect })).toBeUndefined();
  for (const change of [{ x: -1 }, { y: 1 }, { w: 3 }, { h: 0 }, { w: 1.5 }]) {
    expect(() => packMarkerSheet(bytes, { invalid: { ...rect, ...change } })).toThrow(/invalid marker rectangle/i);
  }
});

it('checks the marker PNG chunk CRCs and repeats the same bytes for the same layout', () => {
  const atlas: MarkerAtlas = JSON.parse(readFileSync('src/data/atlas.json', 'utf8'));
  const png = readFileSync('public/assets/spritesheet.png');
  const first = packMarkerSheet(png, atlas)!;
  const second = packMarkerSheet(png, atlas)!;
  expect(first.sheet.equals(second.sheet)).toBe(true);
  const packed = JSON.stringify(packMarkerAtlas(first.atlas));
  expect(JSON.stringify(unpackMarkerAtlas(JSON.parse(packed)))).toBe(JSON.stringify(first.atlas));
  const raw = decode(first.sheet, { checkCrc: true });
  expect(raw.depth).toBe(8);
  expect(raw.channels).toBe(4);
});
