import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';
import { terrainAtlas } from '../src/telescope/terrain-atlas';
import { browserTelescopeSource, telescopeBrowserFilter } from '../build_scripts/vite-telescope-browser';
import { buildPalette } from '../lib/noita-telescope-vm/js/gl/palette.js';
import { buildRegionAtlas, chooseAtlasWidth } from '../lib/noita-telescope-vm/js/gl/atlas.js';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';

const kernel = instantiateWorldKernel(Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer);
type Layers = Parameters<typeof terrainAtlas>[0];

async function compare(layers: Layers, atlasWidth: number) {
  const expected = buildPalette(layers);
  const reference = buildRegionAtlas([...layers], expected, { atlasWidth });
  const result = terrainAtlas(layers, atlasWidth, await kernel);
  if (!result) throw Error('Atlas unexpectedly declined');
  const { data, ...rects } = result.atlas, { data: bytes, ...metadata } = reference;
  expect(rects).toEqual(metadata);
  expect(Buffer.from(data).equals(Buffer.from(bytes))).toBe(true);
  const { indexOf, ...palette } = result.palette, { indexOf: lookup, ...colors } = expected;
  expect(palette).toEqual(colors);
  for (const color of expected.index.keys()) expect(indexOf(color)).toBe(lookup(color));
  return result;
}

it.each([[0, 'normal'], [7, 'normal'], [0, 'nightmare']] as const)(
  'matches every uploaded texel and palette entry for NG+%i %s', async (ngPlus, gameMode) => {
    const { layers } = await generate({ seed: 786433191, ngPlus, gameMode });
    await compare(layers, chooseAtlasWidth(layers, 4096)!);
  }, 20000);

function layer(colors: number[]) {
  const width = colors.length;
  const buffer = new Uint8Array(2 + width * 15).fill(25).subarray(1, -1);
  for (const [x, color] of colors.entries()) {
    buffer.set([color >>> 16, color >>> 8, color], 12 * width + 3 * x);
  }
  return { buffer, width, mapH: 1 };
}

it('keeps the header out, resolves collisions with black and preserves earlier results', async () => {
  let color = 1;
  while ((Math.imul(color, 0x9e3779b1) >>> 20) !== 0) color++;
  const grays = Array.from({ length: 254 }, (_, i) => (i + 1) * 0x10101);
  const direct = Array.from({ length: 252 }, (_, i) => i + 1);
  const sample = layer([0, color, 0xff00ff, color, 0, 0xffffff, 0xfefefe]);
  const before = sample.buffer.slice();
  const result = await compare([sample], 9);
  const first = result.atlas.data.slice();
  await compare([layer(grays), layer(direct)], 257);
  expect(sample.buffer).toEqual(before);
  expect(result.atlas.data).toEqual(first);
  const wasm = await kernel;
  // Index 255 wraps in the original byte lookup and must stay on that path.
  expect(terrainAtlas([layer([...direct, 253])], 256, wasm)).toBeUndefined();
  expect(terrainAtlas([{ ...sample, buffer: before.subarray(1) }], 9, wasm)).toBeUndefined();
  expect(terrainAtlas([sample], 2, wasm)).toBeUndefined();
  await compare([sample], 9);
});

it('checks the original GL resource builder before using its palette and shelf layout', async () => {
  const path = resolve('lib/noita-telescope-vm/js/gl/terrain_resources.js');
  const source = readFileSync(path, 'utf8');
  expect(telescopeBrowserFilter.test(path)).toBe(true);
  const transformed = (await browserTelescopeSource(source, path)).code;
  expect(transformed).toContain('terrainAtlas(layers, atlasWidth)');
  expect(transformed).toContain('packed?.atlas ?? buildRegionAtlas');
  await expect(browserTelescopeSource(source + ' ', path)).rejects.toThrow('Review changed Telescope terrain atlas');
});
