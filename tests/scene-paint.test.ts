import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { PIXEL_SCENE_DATA, ensureScenePixels, initPixelSceneTextures, loadPixelSceneData,
  texturePixelSceneForBiome } from '../lib/noita-telescope-vm/js/pixel_scene_generation.js';
import { appSettings } from '../lib/noita-telescope-vm/js/settings.js';
import { GENERATOR_CONFIG, FILL_BIOME_MATERIALS } from '../lib/noita-telescope-vm/js/generator_config.js';
import { MATERIAL_COLOR_LOOKUP, MATERIAL_COLOR_CONVERSION, MATERIAL_WANG_COLORS } from '../lib/noita-telescope-vm/js/potion_config.js';
import { BIOME_BACKGROUND_COLORS, TILE_OVERLAY_COLORS, materialDisplayColor,
  terrainFillColorForBiome, sceneMaterialFillColorForBiome } from '../lib/noita-telescope-vm/js/image_processing.js';
import { createMaterialPainter, initPixelSceneTextures as initFallback } from '../src/worldgen/scenes/materials';
import { recolorPixelSceneForBiome, recolorPixelScene as originalMarker } from '../lib/noita-telescope-vm/js/pixel_scene_generation.js';
import { tint, recolorPixelScene } from '../src/worldgen/scenes/tint';
import { initMaterialAtlas } from '../src/telescope/terrain-material-atlas';
import { paintNativeScene } from '../src/telescope/scene-paint';
import { applySceneForceAir, type PaintedScene } from '../src/telescope/terrain-scenes';
import { instantiateWorldKernel, type WorldKernel } from '../src/telescope/world-kernel';

// The independent reference owns a separate atlas. Load the renderer’s copy
// from the same local fixtures through its normal parser, too.
vi.mock('../src/worldgen/terrain-assets', () => ({ fetchWorldAsset: (path: string) => fetch(path) }));
let kernel: WorldKernel;
let scalarMs = 0, nativeMs = 0;
const original = appSettings.recolorMaterials;
// The reference populates these initially empty JS dictionaries on startup.
const palette = { tiles: TILE_OVERLAY_COLORS as Record<string, number>,
  background: BIOME_BACKGROUND_COLORS as Record<string, number>, settings: appSettings,
  convert: MATERIAL_COLOR_CONVERSION as Record<number, number>, full: { material: sceneMaterialFillColorForBiome, terrain: terrainFillColorForBiome } };
const fallback = createMaterialPainter({ palette, config: GENERATOR_CONFIG, fills: FILL_BIOME_MATERIALS as Record<number, string>,
  wang: MATERIAL_WANG_COLORS as Record<string, string>, lookup: MATERIAL_COLOR_LOOKUP as Record<string, string>,
  display: materialDisplayColor });

function matchBytes(left: PaintedScene, right: PaintedScene, name: string) {
  for (const key of ['pixels', 'airMask'] as const) {
    const a = left[key], b = right[key];
    if (a === null && b === null) continue;
    if (!a || !b || Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.length), Buffer.from(b.buffer, b.byteOffset, b.length)))
      throw Error('Scene fallback mismatch ' + name + ' ' + key);
  }
}
beforeAll(async () => {
  kernel = await instantiateWorldKernel(Uint8Array.from(await readFile('src/telescope/worldgen.wasm')).buffer);
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async path =>
    new Response(await readFile(new URL(String(path), new URL('../lib/noita-telescope-vm/js/', import.meta.url)))));
  try {
    await loadPixelSceneData();
    expect(await initPixelSceneTextures()).toBeTruthy();
    expect(await initMaterialAtlas()).toBeTruthy();
    expect(await initFallback()).toBeTruthy();
  } finally { fetch.mockRestore(); }
}, 30_000);
afterAll(() => { appSettings.recolorMaterials = original; });

function check(source: Uint8Array, w: number, h: number, name: string, biome: string, x: number, y: number) {
  const start = performance.now();
  const ref: PaintedScene = texturePixelSceneForBiome(name, source, w, h, biome, x, y);
  const ready = performance.now();
  const candidate = fallback(name, source, w, h, biome, x, y);
  matchBytes(ref, candidate, name + '/' + biome);
  applySceneForceAir(source, ref);
  const nativeStart = performance.now();
  const result = paintNativeScene(source, w, h, biome, x, y, kernel);
  scalarMs += ready - start;
  nativeMs += performance.now() - nativeStart;
  if (!result) throw Error('Native path rejected ' + name + ' in ' + biome);
  for (const key of ['pixels', 'airMask'] as const) {
    const a = ref[key], b = result[key];
    if (a === null && b === null) continue;
    if (!a || !b || a.length !== b.length) throw Error(name + ' in ' + biome + ' ' + key + ' size mismatch');
    if (Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.byteLength), Buffer.from(b.buffer, b.byteOffset, b.byteLength)) === 0) continue;
    const pos = a.findIndex((v, i) => v !== b[i]);
    const cell = pos >> 2;
    throw Error(name + ' in ' + biome + ' ' + key + ' at ' + [x + cell % w, y + Math.floor(cell / w)] +
      ' input=' + source.slice(pos & ~3, (pos & ~3) + 4) + ' channel=' + pos % 4 + ': ' + b[pos] + ' != ' + a[pos]);
  }
  return result;
}

it('matches every authored stencil, including texture holes, partial alpha and force air', async () => {
  appSettings.recolorMaterials = true;
  let count = 0, cells = 0;
  for (const [key, record] of Object.entries(PIXEL_SCENE_DATA) as [string, any][]) {
    await ensureScenePixels(record, { art: false });
    if (!record.imgElement) continue;
    check(record.imgElement, record.width, record.height, record.name, key.split('/')[0],
      (count % 3 - 1) * 35840 - 517, (count * 317 % 24576) - 7168);
    count++;
    cells += record.width * record.height;
  }
  console.log('Native scene parity', { count, cells, scalarMs, nativeMs });
  expect({ count, cells }).toEqual({ count: 352, cells: 45_739_143 });
}, 90000);

it('matches all configured biomes, both palettes, negative world coordinates, height limits and underlying fills', () => {
  const colors = [0, 66, 0x123456, ...Object.keys(MATERIAL_COLOR_LOOKUP).map(key => parseInt(key, 16))];
  const w = 42, h = Math.ceil(colors.length * 4 / w) + 9;
  const source = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const rgb = colors[i >> 2] ?? 0xffffff;
    source.set([rgb >>> 16, rgb >>> 8, rgb, [0, 37, 254, 255][i % 4]], i * 4);
  }
  for (const recolor of [true, false]) {
    appSettings.recolorMaterials = recolor;
    for (const biome of [...Object.keys(GENERATOR_CONFIG), 'missing', 'missing@crypt', 'the_sky@the_end']) {
      check(source, w, h, 'cavern', biome, -35851, 425 - h);
      const actual = tint(palette, 'shop', source, biome);
      const expected = recolorPixelSceneForBiome('shop', source, biome);
      expect(Buffer.compare(Buffer.from(actual), Buffer.from(expected))).toBe(0);
    }
  }
}, 30000);

it('matches material substitutions and downsampled texture blocks including clipped rows', () => {
  const w = 61, h = 67;
  const bytes = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const rgb = [0xffffff, 66, 0x123456, 0x222222, 0x010101][i % 5];
    bytes.set([rgb >>> 16, (rgb >>> 8) & 255, rgb & 255, [0, 37, 254, 255][i % 4]], i * 4);
  }
  const copy = bytes.slice();
  expect(recolorPixelScene(bytes, 0x123456, 0xffffff)).toEqual(originalMarker(bytes, 0x123456, 0xffffff));
  for (const biome of ['coalmine', 'crypt', 'snowcastle', 'missing@crypt', 'holymountain@lava']) {
    for (const level of [1, 2, 3]) {
      const args = ['shop', bytes, w, h, biome, -25, 8457, level] as const;
      matchBytes(texturePixelSceneForBiome(...args), fallback(...args), biome + '/' + level);
    }
  }
  expect(bytes).toEqual(copy);
});

it('falls back for invalid coordinates and old, failed or truncated kernels, and owns its output', () => {
  const source = new Uint8Array([0, 0, 66, 255]);
  const first = check(source, 1, 1, 'shop', 'crypt', 3, -1);
  const copy = structuredClone(first);
  const input = (x: number, engine: WorldKernel) => paintNativeScene(source, 1, 1, 'crypt', x, 4, engine);
  expect(input(0.5, kernel)).toBeUndefined();
  expect(input(2 ** 32, kernel)).toBeUndefined();
  const old = { ...kernel };
  delete old.scene_paint;
  expect(input(0, old)).toBeUndefined();
  for (const patch of [{ input_ptr: () => 0 }, { scene_atlas: () => 0 }, { scene_paint: () => 0 },
    { scene_paint: () => { throw Error('trap'); } }, { output_len: () => 1 }, { output_ptr: () => -1 }])
    expect(input(0, { ...kernel, ...patch })).toBeUndefined();
  expect(first).toEqual(copy);
});
