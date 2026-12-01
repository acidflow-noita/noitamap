import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { questMoonEffect } from '../src/telescope/quest-moon';
import { decodePngToRgba } from '../src/telescope/png-decode';

it('separates only the two foreground scenes from terrain in both source inventories', () => {
  for (const prefix of ['general', 'spliced']) {
    expect(questMoonEffect(`${prefix}/moon`)).toBe('sun');
    expect(questMoonEffect(`${prefix}/moon_dark`)).toBe('dark_sun');
  }
  for (const key of ['general/moon_room', 'moon_room/scene', 'spliced/watercave_edge', 'general/orbroom'])
    expect(questMoonEffect(key)).toBeUndefined();
});

it('uses the original Moon and composes every Dark Moon cell from native scene sources', async () => {
  const archive = await JSZip.loadAsync(await readFile('public/data.zip'));
  const native = (name: string) => archive.file(`data/biome_impl/spliced/${name}.png`)!.async('nodebuffer');
  expect((await readFile('src/portals/suns/moon.png')).equals(await native('moon_visual'))).toBe(true);
  const files = await Promise.all([native('moon_dark_background'), native('moon_dark_visual'),
    native('moon_dark'), readFile('src/portals/suns/dark-moon.png')]);
  const [wall, visual, material, actual] = files.map(f => decodePngToRgba(
    f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer));
  expect([actual.width, actual.height]).toEqual([512, 512]);
  const expected = new Uint8ClampedArray(wall.data);
  let blood = 0, art = 0, open = 0;
  for (let i = 0; i < expected.length; i += 4) {
    if (visual.data[i + 3]) {
      expected.set(visual.data.subarray(i, i + 4), i);
      art++;
    } else if (material.data[i] === 131 && material.data[i + 1] === 0 && material.data[i + 2] === 0 && material.data[i + 3]) {
      // Noita's blood is #830000, with 0xaa opacity. The wall is opaque under it.
      expected[i] = Math.round((131 * 170 + wall.data[i] * 85) / 255);
      expected[i + 1] = Math.round(wall.data[i + 1] / 3);
      expected[i + 2] = Math.round(wall.data[i + 2] / 3);
      blood++;
    } else if (!wall.data[i + 3]) open++;
  }
  expect(blood).toBe(5537);
  expect(art).toBe(60568);
  expect(open).toBeGreaterThan(70000);
  expect(Buffer.from(actual.data).equals(Buffer.from(expected))).toBe(true);
});
