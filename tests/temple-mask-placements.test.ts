import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import sharp from 'sharp';
import { beforeAll, expect, it, vi } from 'vitest';
import { templeCrystals } from '../src/telescope/temple-crystals';
import { loadInstantSceneMasks } from '../src/telescope/instant-scene-masks';
import { loadTempleMaskPixels, templeMaskPlacements } from '../src/telescope/temple-mask-placements';

let archive: JSZip;
vi.mock('../src/data-archive', () => ({ getDataZip: async () => archive }));

type Call = { key: string; offset: number };
const scripts = new Map<number, Call[]>();

beforeAll(async () => {
  archive = await JSZip.loadAsync(await readFile('public/data.zip'));
  const text = (name: string) => archive.file(name)!.async('string');
  const manifest = (await text('data/biome/_biomes_all.xml')).replace(/<!--[\s\S]*?-->/g, '');
  for (const [tag] of manifest.matchAll(/<Biome\s[^>]*>/g)) {
    const file = tag.match(/biome_filename="(data\/biome\/temple_altar(?:_left|_right(?:_snowcave|_snowcastle)?)?\.xml)"/)?.[1];
    if (!file) continue;
    const color = parseInt(tag.match(/color="(\w+)"/)![1], 16);
    const path = (await text(file)).match(/lua_script="([^"]+)"/)![1];
    const init = (await text(path)).match(/function init\([\s\S]*?\nend/)![0];
    // The shipped init functions use literal file paths and integer offsets.
    // Extract every call in order rather than duplicating the placement table.
    const calls = [...init.matchAll(/^\s*LoadPixelScene\(\s*"data\/biome_impl\/(temple\/\w+)\.png",\s*"[^"]*",\s*x,\s*y((?:[+-]\d+)+),/gm)];
    expect(calls.length).toBeGreaterThan(0);
    scripts.set(color, calls.map(([, key, arithmetic]) => ({
      key, offset: arithmetic.match(/[+-]\d+/g)!.reduce((sum, n) => sum + Number(n), 0),
    })));
  }
  expect(scripts.size).toBe(5);
});

it.each(['noita-telescope', 'noita-telescope-vm'])('uses the game Lua mask placements without moving %s crystal markers', async fork => {
  const source = await readFile('lib/' + fork + '/js/static_spawns.js', 'utf8');
  const upstream = new Map([...source.matchAll(/0x(\w+): \{biome: "temple_altar[^"]*", name: "(\w+)", offsetY: (\d+)\}/g)]
    .map(([, color, name, offset]) => [parseInt(color, 16), { key: 'temple/' + name, offset: Number(offset) }]));
  for (const suffix of ['', '_newgame_plus', '_nightmare']) {
    const { data, info } = await sharp('lib/' + fork + '/data/biome_maps/biome_map' + suffix + '.png')
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const pixels = Uint32Array.from({ length: info.width * info.height }, (_, i) => 0xff000000 | (data.readUInt32BE(i * 4) >>> 8));
    for (const pw of [-1, 0, 1]) {
      const input = [], expected = [];
      for (const [i, color] of pixels.entries()) {
        const calls = scripts.get(color);
        if (!calls) continue;
        const x = (i % info.width - info.width / 2 + pw * info.width) * 512;
        const y = (Math.floor(i / info.width) - 14) * 512;
        const record = upstream.get(color)!;
        input.push({ key: record.key, x, y: y + record.offset });
        for (const call of calls) expected.push({ key: call.key, x, y: y + call.offset });
      }
      expect(input.length).toBeGreaterThan(0);
      const original = structuredClone(input), crystals = templeCrystals(input, pw);
      const placements = templeMaskPlacements(input, pixels, info.width);
      expect(placements).toEqual(expected);
      expect(templeMaskPlacements(placements, pixels, info.width)).toEqual(expected);
      expect(input).toEqual(original);
      expect(templeCrystals(input, pw)).toEqual(crystals);
    }
  }
});

it('reserves exactly the extra exit’s FORCE AIR pixels, leaving painted black untouched', async () => {
  const extra = [...scripts.values()].find(calls => calls.length > 1)![1];
  const file = archive.file('data/biome_impl/' + extra.key + '.png')!;
  const { data, info } = await sharp(await file.async('nodebuffer')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  expect(loadTempleMaskPixels('temple/altar')).toBeUndefined();
  const pending = loadTempleMaskPixels(extra.key);
  expect(loadTempleMaskPixels(extra.key)).toBe(pending);
  const [mask] = await loadInstantSceneMasks([{ key: extra.key, x: 0, y: extra.offset }],
    key => loadTempleMaskPixels(key)!);
  expect([mask.width, mask.height]).toEqual([info.width, info.height]);
  const expected = new Uint8Array(mask.bits.length);
  for (let index = 0; index < info.width * info.height; index++) {
    if (data.readUInt32BE(index * 4) === 0x000042ff) expected[index >> 3] |= 1 << (index & 7);
  }
  expect(expected.some(Boolean)).toBe(true);
  expect(mask.airBits).toEqual(expected);
  expect(mask.bits.some(Boolean)).toBe(false);
});

it('leaves other rooms, non-chunk placements and overwritten temple cells alone', () => {
  const pixels = new Uint32Array(64 * 48);
  const input = [{ key: 'temple/altar_top', x: 0, y: -40 }, { key: 'temple/altar_right', x: 0, y: 256 },
    { key: 'temple/altar_right', x: 1, y: 256 }, { key: 'temple/altar_right', x: 0, y: 251 }];
  expect(templeMaskPlacements(input, pixels, 64)).toEqual(input);
  pixels[64 * 14 + 32] = [...scripts.entries()].find(([, calls]) => calls.length > 1)![0];
  expect(templeMaskPlacements(input.slice(2), pixels, 64)).toEqual(input.slice(2));
});
