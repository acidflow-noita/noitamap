import { readFileSync } from 'node:fs';
import { decode, encode } from 'fast-png';
import { expect, it } from 'vitest';
import { packMarkerSheet, type MarkerAtlas } from '../build_scripts/marker-sheet';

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
