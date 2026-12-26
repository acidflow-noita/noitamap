import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { buildTerrainResources as reference } from '../lib/noita-telescope-vm/js/gl/terrain_resources.js';
import { buildChunkIndirection as originalMap } from '../lib/noita-telescope-vm/js/gl/indirection.js';
import { buildPalette } from '../lib/noita-telescope-vm/js/gl/palette.js';
import { buildRegionAtlas } from '../lib/noita-telescope-vm/js/gl/atlas.js';
import { BIOME_COLOR_TO_NAME } from '../lib/noita-telescope-vm/js/generator_config.js';
import { buildTerrainResources, buildChunkIndirection } from '../src/telescope/terrain-resources';
import { buildTerrainAtlas } from '../src/telescope/terrain-atlas';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';

const kernel = instantiateWorldKernel(Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer);

function compare(result: ReturnType<typeof buildTerrainAtlas>,
  expected: { palette: ReturnType<typeof buildPalette>; atlas: ReturnType<typeof buildRegionAtlas> }) {
  const { data, ...layout } = result.atlas, { data: bytes, ...other } = expected.atlas;
  expect(layout).toEqual(other);
  expect(Buffer.from(data).equals(Buffer.from(bytes))).toBe(true);
  const { indexOf, ...palette } = result.palette, { indexOf: prior, ...colors } = expected.palette;
  expect(palette).toEqual(colors);
  for (const color of colors.index.keys()) expect(indexOf(color)).toBe(prior(color));
}

it.each([[0, 'normal'], [7, 'normal'], [0, 'nightmare']] as const)(
  'matches every resource and all vertical masks for NG+%i %s', async (ngPlus, gameMode) => {
    const { layers, biomeData } = await generate({ seed: 786433191, ngPlus, gameMode });
    const opts = { isNGP: ngPlus > 0, gameMode, maxTextureSize: 4096,
      lut: { recolorMaterials: true, clearSpawnPixels: true } };
    const expected = reference(layers, biomeData, opts);
    const result = buildTerrainResources(layers, biomeData, opts);
    compare(result, expected);
    compare(buildTerrainAtlas(layers, opts.maxTextureSize, undefined, await kernel), expected);
    expect(result.stats).toEqual(expected.stats);
    expect(result.paletteLUT).toEqual(expected.paletteLUT);
    expect(result.regions).toEqual(expected.regions);
    expect(result.indirection).toEqual(expected.indirection);
    const { width, height } = result.indirection;
    for (const row of [0, height - 1]) {
      const pixels = new Uint32Array(width * height);
      for (let y = 0; y < height; ++y) pixels.set(biomeData.pixels.subarray(row * width, row * width + width), y * width);
      expect(buildChunkIndirection({ pixels }, layers, result.regions, opts))
        .toEqual(originalMap({ pixels }, layers, expected.regions, opts));
    }
  }, 20000);

function row(colors: number[]) {
  const width = colors.length;
  const buffer = new Uint8Array(2 + width * 15).fill(248).subarray(1, -1);
  colors.forEach((c, i) => buffer.set([c >>> 16, c >>> 8, c], 12 * width + 3 * i));
  return { width, mapH: 1, buffer };
}

it('preserves header exclusion, gray collapse, an absent layer and the byte-index overflow sentinel', async () => {
  const direct = Array.from({ length: 253 }, (_, i) => 253 - i);
  const gray = Array.from({ length: 256 }, (_, i) => i * 0x10101);
  const layers = [row(gray), row(direct), { width: 0, mapH: 0 }, row([253, 2, 0xffffff, 253])];
  const palette = buildPalette(layers);
  const expected = { palette, atlas: buildRegionAtlas(layers, palette, { atlasWidth: 257 }) };
  const result = buildTerrainAtlas(layers, 1024, 257, await kernel);
  expect(result.atlas.unknownColors).toBe(3);
  expect(result.atlas.rects[2]).toBeNull();
  compare(result, expected);
  expect(() => buildTerrainAtlas([row([...direct, 254])], 4096)).toThrow('palette overflow');
  expect(() => buildTerrainAtlas([row(direct)], 4096, 128)).toThrow();
  expect(() => buildTerrainAtlas([{ ...row([1]), buffer: new Uint8Array(3) }], 4096)).toThrow();
});

it('preserves first ownership and counts three competing claims as one conflict', () => {
  const [color, biomeName] = Object.entries(BIOME_COLOR_TO_NAME).find(([, name]) => !!name)!;
  const base = { ...row([1,2,3]), biomeName, correctedX: 18200, correctedY: 7700, minX: 0, minY: 0, w: 512, h: 512 };
  const claims = { ...base, validChunks: new Set(['0,0', '1,0', '-1,0', '0,-1', '70,0', '0,48']) };
  const layers = [base, claims, { ...claims, validChunks: ['0,0'] }];
  const map = { pixels: new Uint32Array(70 * 48).fill(Number(color)) };
  const result = buildTerrainResources(layers, map), expected = reference(layers, map);
  expect(result.indirection).toEqual(expected.indirection);
  expect(result.indirection.conflicts).toBe(1);
  expect(result.indirection.covered).toBe(2);
  expect(result.indirection.slots.slice(0,2)).toEqual(Uint16Array.of(0,1));
});
