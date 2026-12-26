import { expect, it } from 'vitest';
import { loadArchive, ensurePixels, sceneMask, type SceneData, type SpawnData } from '../src/worldgen/scenes/archive';
import { sceneIndex, sceneFolder } from '../src/worldgen/scenes/keys';
import { createSceneSelector } from '../src/worldgen/scenes/selection';
import { pyramidRooms } from '../src/worldgen/catalog/scene-lists.js';
import { tint } from '../src/worldgen/scenes/tint';
import { markCompiledScan } from '../src/telescope/scene-corners';

const layout = () => {
  const field = () => new Uint32Array(70 * 48).fill(0x323456);
  return { pixels: field(), heavenPixels: field(), hellPixels: field() };
};

it('preserves authored key families, shared rooms, aliases, and exact Pyramid offsets', () => {
  const general = new Set(['cavern']);
  const key = sceneIndex({ coalmine: {}, pyramid: {} }, general);
  expect(key('coalmine', 'cavern')).toBe('general/cavern');
  expect(key('coalmine', 'shop')).toBe('coalmine/shop');
  expect(key('mountain_entrance', 'cavern')).toBe('mountain/cavern');
  expect(key('unknown', 'shop')).toBe('general/shop');
  expect(sceneFolder('rainforest_dark')).toBe('rainforest');
  expect(sceneFolder('the_end')).toBe('crypt');
  const pyramid = pyramidRooms(), map = layout();
  const scene = { width: 8, height: 4, isCosmetic: false };
  const data = { 'pyramid/stairs_right': scene, 'pyramid/stairs_left': scene };
  const { loadRandomPixelScene } = createSceneSelector({ pyramid, names: {}, key, general,
    current: () => data, wang: {}, lookup: () => ({ biome: 'pyramid' }) });
  const roll = (list: typeof pyramid.g_pixel_scene_02) =>
    loadRandomPixelScene(map, 'pyramid', list, 101, 0, 8, 47);
  expect(roll(pyramid.g_pixel_scene_02)?.x).toBe(14);
  expect(roll(pyramid.g_pixel_scene_04)?.x).toBe(3);
  expect(roll([...pyramid.g_pixel_scene_02])?.x).toBe(8);
});

it('respects the fourth inclusive probe, changing inputs, material order and empty options', () => {
  const map = layout();
  const general = new Set<string>(), name = 'stairs', biome = 'crypt';
  const record = { width: 256, height: 14, isCosmetic: false, hasAir: true };
  const data = { 'crypt/stairs': record };
  const probes: number[][] = [];
  let reject = true;
  const selector = createSceneSelector({ current: () => data, names: { 0x323456: biome },
    key: sceneIndex({ crypt: {} }, general), general, wang: { gold: 'ccbb88', sand: 'ffaa23' },
    lookup(_, x, y) {
      probes.push([x, y]);
      return { biome: reject && x === 320 && y === 142 ? 'lake' : biome };
    },
    full: { backgrounds: { crypt: { stairs: 'stair_bg' } }, tiles: {}, fill: () => undefined },
  });
  const choices = [{ name, prob: 1, color_material: { 'eeeeee': ['sand'], '000002': ['gold'] } }];
  const select = () => selector.loadRandomPixelScene(map, biome, choices, 42, 0, 64, 128);
  expect(select()).toBeNull();
  expect(probes).toEqual([[64, 128], [320, 128], [64, 142], [320, 142]]);
  reject = false;
  const clear = select();
  expect(clear).toMatchObject({ variantKey: '000002=ccbb88&eeeeee=ffaa23&biome=crypt',
    material: 'sand', backgroundArt: 'stair_bg', x: 64, y: 128 });
  markCompiledScan(map);
  probes.length = 0;
  expect(select()).toEqual(clear);
  expect(probes).toEqual([[192, 135]]);
  record.isCosmetic = true;
  expect(select()).toBeNull();
  expect(selector.loadRandomPixelScene(map, biome, [], 1, 0, 0, 0)).toBeNull();
  expect(selector.loadPixelScene(map, biome, name, 1, 0, 0, 0, false)).not.toBeNull();
  expect(selector.loadPixelScene(map, biome, name, 1, 0, 0, 0, true)).toBeNull();
});

it('packs high-bit coverage and refuses truncated or oversized runs', () => {
  expect(sceneMask(20, [3, 13, 1, 1, 2])).toEqual(new Uint8Array([31, 255, 64]));
  expect(sceneMask(11, [0, 11])).toEqual(new Uint8Array([255, 224]));
  for (const runs of [[1, -2, 4], [1.2, 1.8], [0, 2], [4], []]) expect(() => sceneMask(3, runs)).toThrow();
  expect(() => sceneMask(99_999_999, [0])).toThrow();
});

it('uses valid metadata without decoding and recovers only stale rows with a bounded local read', async () => {
  const calls: string[] = [];
  const source = {
    key: sceneIndex({ crypt: {} }, new Set()), settings: { clearSpawnPixels: true },
    catalog: { crypt: { extra: [{ name: 'stale' }, { name: 'regular' }, { name: 'regular' }, { name: '' }] } },
    tables: { crypt: [{ color: 0x123456 }] },
    async read(path: string) {
      calls.push(path);
      return { width: 3, height: 1, data: new Uint8Array([18, 52, 86, 255, 0, 0, 66, 255, 8, 8, 8, 127]) };
    },
  };
  const data: SceneData = {}, spawns: SpawnData = {};
  const row = { width: 3, height: 1, spawns: [0, 0, 0], hasAir: true, hasBiomeFill: true, artMask: [0, 2, 1] };
  await loadArchive(source, data, spawns, {
    visual: () => 'fg', backgrounds: {}, skipEdges: new Set(['crypt/regular']),
    metadata: async () => ({ scenes: { 'crypt/regular': row, 'crypt/stale': { ...row, spawns: [3, 0, 0] } } }),
  });
  expect(Object.keys(data)).toEqual(['crypt/stale', 'crypt/regular']);
  expect(calls).toEqual(['../data/pixel_scenes/crypt/stale.png', '../data/pixel_scenes/crypt/fg.png']);
  expect(spawns['crypt/stale']).toEqual(spawns['crypt/regular']);
  const entry = data['crypt/regular'];
  expect(entry).toMatchObject({ skipEdgeTextures: true, imgElement: null, isCosmetic: false, artMask: new Uint8Array([192]) });
  calls.length = 0;
  await Promise.all([ensurePixels(source, entry, { art: false }), ensurePixels(source, entry), ensurePixels(source, entry)]);
  expect(calls).toEqual(['../data/pixel_scenes/crypt/regular.png', '../data/pixel_scenes/crypt/fg.png']);
  expect(entry.imgElement?.slice(0, 4)).toEqual(new Uint8Array(4));
  expect(entry.visualArt?.data[0]).toBe(18);
  const broken = { ...entry, imgElement: null, width: 4 };
  await expect(ensurePixels(source, broken)).rejects.toThrow('Stale scene dimensions');
  broken.width = 3;
  await ensurePixels(source, broken);
  expect(broken.imgElement).toEqual(entry.imgElement);
  await expect(ensurePixels(source, { ...entry, imgElement: null, dir: '../untrusted' })).rejects.toThrow('Invalid scene name');
});

it('preserves classic zero-color, transparent RGB, authored air and mutable settings', () => {
  const settings = { recolorMaterials: true };
  const palette = { tiles: { crypt: 0 }, background: { crypt: 0x123456 }, convert: { 0x010203: 0x654321 }, settings };
  const bytes = new Uint8Array([9, 9, 9, 0, 0, 0, 66, 255, 1, 2, 3, 128]);
  expect(tint(palette, 'shop', bytes, 'crypt')).toEqual(new Uint8Array([255, 0, 255, 0, 18, 52, 86, 0, 101, 67, 33, 128]));
  settings.recolorMaterials = false;
  expect(tint(palette, 'eyespot', bytes, 'crypt').slice(7)).toEqual(bytes.slice(7));
});
