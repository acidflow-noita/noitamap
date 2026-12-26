import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import * as originalAtlas from '../lib/noita-telescope-vm/js/gl/material_atlas.js';
import * as originalEngine from '../lib/noita-telescope-vm/js/gl/engine_resources.js';
import * as originalChunks from '../lib/noita-telescope-vm/js/gl/chunk_textures.js';
import * as originalPalette from '../lib/noita-telescope-vm/js/gl/palette.js';
import { MATERIAL_DATA } from '../lib/noita-telescope-vm/js/potion_config.js';
import { BIOME_ENGINE } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { updateSettings } from '../lib/noita-telescope-vm/js/settings.js';
import { textureMeans } from '../build_scripts/vite-terrain-textures';
import * as material from '../src/telescope/terrain-material-atlas';
import { buildMatColorTable } from '../src/telescope/terrain-material-table';
import { buildPaletteFromColors, buildPaletteLUT } from '../src/telescope/terrain-palette';
import { buildChunkTextures, buildNoiseTable512, repeatChunkRow } from '../src/telescope/terrain-chunks';
import { buildEngineResources, buildEngineTable, buildPlaneEngineChunks,
  buildSinHashAndGrids, surfaceNoisePhase } from '../src/telescope/terrain-engine';

const base = 'lib/noita-telescope-vm/data/material_atlas';
const data = new Uint8Array(readFileSync(base + '.bin'));
const layout = JSON.parse(readFileSync(base + '.json', 'utf8'));
const atlas = material.decodeMaterialAtlas(layout, data);
const fetchAsset = vi.hoisted(() => vi.fn());
vi.mock('../src/worldgen/terrain-assets', () => ({ fetchWorldAsset: fetchAsset }));
const manifest = vi.hoisted(() => ({ means: [] as number[] }));
vi.mock('virtual:noitamap-packed-textures', () => ({ default: { 'material_atlas.bin': manifest } }));

function bytes(a: ArrayBufferView, b: ArrayBufferView) {
  expect(Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(Buffer.from(b.buffer, b.byteOffset, b.byteLength))).toBe(true);
}

it('shares one fetch, retries a rejected pair and publishes only a validated immutable atlas', async () => {
  fetchAsset.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(new Response());
  const pending = material.initMaterialAtlas();
  expect(material.initMaterialAtlas()).toBe(pending);
  await expect(pending).rejects.toThrow(/fetch failed/);
  expect(material.getMaterialAtlas()).toBeNull();
  fetchAsset.mockResolvedValueOnce(Response.json(layout)).mockResolvedValueOnce(new Response(data));
  manifest.means = textureMeans(data, layout);
  const loaded = await material.initMaterialAtlas();
  expect(material.getMaterialAtlas()).toBe(loaded);
  expect(fetchAsset.mock.calls).toEqual(Array.from({ length: 2 }, () =>
    [['../data/material_atlas.json'], ['../data/material_atlas.bin']]).flat());
  bytes(buildMatColorTable(loaded).data, originalEngine.buildMatColorTable(atlas).data);
});

it('rejects dimension, count, bounds and rectangle errors before unsigned packing', () => {
  const decode = (textures: Record<string, number[]>, width = 2) =>
    material.decodeMaterialAtlas({ width, height: 1, textures }, new Uint8Array(8));
  for (const rect of [[0, 0, 3, 1], [-1, 0, 1, 1], [0, 0, 0, 1], [0, .5, 1, 1], [0, 0, 1]])
    expect(() => decode({ a: rect })).toThrow(/rectangle/);
  expect(() => decode({}, 1)).toThrow(/dimensions/);
  expect(() => decode({})).toThrow(/count/);
  expect(() => decode(Object.fromEntries(Array.from({length: 256}, (_, i) => [i, [0, 0, 1, 1]])))).toThrow(/count/);
});

it('matches every atlas entry, wrapped texels, mean luminosity and alpha in both texture paths', () => {
  const keys = Object.keys(layout.textures).sort();
  expect(atlas.entryCount).toBe(keys.length);
  expect(atlas.meta).toEqual(Uint16Array.from(keys.flatMap(key => layout.textures[key])));
  for (const m of MATERIAL_DATA) {
    expect(material.materialAtlasEntry(atlas, m.name)).toBe(keys.indexOf(m.texture) + 1);
    expect(material.materialAlpha(m.name)).toBe(originalAtlas.materialAlpha(m.name));
    expect(material.materialFlatAlpha(atlas, m.name)).toBe(originalAtlas.materialFlatAlpha(atlas, m.name));
  }
  for (let entry = 1; entry <= keys.length; entry++) {
    expect(material.atlasEntryMeanRGB(atlas, entry)).toBe(originalAtlas.atlasEntryMeanRGB(atlas, entry));
    expect(material.atlasEntryMeanAlpha(atlas, entry)).toBe(originalAtlas.atlasEntryMeanAlpha(atlas, entry));
    const [,, w, h] = layout.textures[keys[entry - 1]];
    for (const [x, y] of [[0, 0], [w - 1, h - 1], [-w, -h], [-1, -1], [278661, -385674]]) {
      expect(material.materialTexelRGBA(atlas, entry, x, y)).toBe(originalAtlas.materialTexelRGBA(atlas, entry, x, y));
    }
  }
  const table = buildMatColorTable(atlas).data;
  structuredClone(table, { transfer: [table.buffer] });
  bytes(buildMatColorTable(atlas).data, originalEngine.buildMatColorTable(atlas).data);
  for (const a of [0, 255, 128]) {
    const single = material.decodeMaterialAtlas({ width: 1, height: 1, textures: { one: [0, 0, 1, 1] } },
      Uint8Array.of(255, 255, 255, a));
    expect(material.atlasEntryMeanAlpha(single, 1)).toBe(a);
    expect(material.materialTexelRGBA(single, 1, -12, 23)).toBe(a ? (a << 24 | 0xffffff) >>> 0 : -1);
  }
});

it('preserves all palette modes, gray order, the last legal byte and overflow checks', () => {
  const colors = [0, 0xffffff, 0x777777, 0x010101, ...Array.from({ length: 253 }, (_, i) => 253 - i)];
  const palette = buildPaletteFromColors(colors), reference = originalPalette.buildPaletteFromColors(colors);
  expect([...palette.index]).toEqual([...reference.index]);
  expect(palette.size).toBe(256);
  expect(palette.indexOf(253)).toBe(255);
  expect(() => buildPaletteFromColors([...colors, 254])).toThrow(/palette overflow/);
  for (const whiteMode of ['air', 'gray', 'direct'] as const) for (const clearSpawnPixels of [true, false])
    for (const recolorMaterials of [true, false]) {
      const opts = { whiteMode, clearSpawnPixels, recolorMaterials };
      bytes(buildPaletteLUT(palette, opts), originalPalette.buildPaletteLUT(reference, opts));
    }
  bytes(buildNoiseTable512().data, originalChunks.buildNoiseTable512().data);
});

it.each([[0, 'normal'], [7, 'normal'], [0, 'nightmare']] as const)(
  'matches palette, lattice and foreground for all three planes on NG+%i %s', async (ngPlus, gameMode) => {
    const { layers, biomeData, W, GENERATOR_CONFIG } = await generate({ seed: 786433191, ngPlus, gameMode });
    const expected = originalEngine.buildEngineResources(layers, biomeData, GENERATOR_CONFIG, W);
    const engine = buildEngineResources(layers, biomeData, GENERATOR_CONFIG, W);
    bytes(engine.chunk, expected.chunk);
    bytes(engine.lattice.chunkCovered, expected.lattice.chunkCovered);
    const palette = originalPalette.buildPalette(layers);
    bytes(material.buildPaletteMaterialTable(atlas, palette), originalAtlas.buildPaletteMaterialTable(atlas, palette));
    const aggregate = Uint32Array.from(BIOME_ENGINE, (b: { color: number }) => b.color);
    const mixed = new Uint32Array(W * 48);
    for (let i = 0; i < mixed.length; i++) mixed[i] = aggregate[i % aggregate.length] | 0xf0000000;
    bytes(buildPlaneEngineChunks(mixed, engine.lattice.chunkCovered),
      originalEngine.buildEngineResources(layers, { pixels: mixed }, GENERATOR_CONFIG, W).chunk);
    for (const recolorMaterials of [false, true]) {
      updateSettings({ recolorMaterials });
      const base = buildChunkTextures(biomeData, W), fill = material.buildFillMaterialTable(atlas, biomeData, W);
      for (const row of [-1, 0, 47]) {
        const pixels = new Uint32Array(W * 48);
        for (let y = 0; y < 48; y++) {
          const offset = (row < 0 ? y : row) * W;
          pixels.set(biomeData.pixels.subarray(offset, offset + W), y * W);
        }
        if (row >= 0) bytes(repeatChunkRow(biomeData.pixels, row), pixels);
        const reference = originalChunks.buildChunkTextures({ pixels }, W);
        const project = (v: Uint8Array) => row < 0 ? v : repeatChunkRow(v, row);
        bytes(project(base.chunk), reference.chunk);
        bytes(project(base.fg), reference.fg);
        bytes(project(fill), originalAtlas.buildFillMaterialTable(atlas, { pixels }, W));
      }
    }
  });

it.each([0, 1, 195331, 786433191, 2147483645, 2147483646, 2147483647, 4294967295])(
  'matches all engine and cave words, including phase rounding and transfer, for seed %i', seed => {
    expect(surfaceNoisePhase(seed)).toBe(originalEngine.surfaceNoisePhase(seed));
    const actual = buildEngineTable(seed), expected = originalEngine.buildEngineTable(seed);
    expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
    bytes(actual.data, expected.data);
    structuredClone(actual, { transfer: [actual.data.buffer] });
    bytes(buildEngineTable(seed).data, expected.data);
    bytes(buildSinHashAndGrids(seed).data, originalEngine.buildSinHashAndGrids(seed).data);
  });
