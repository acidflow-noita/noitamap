import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { scanSceneSpawns } from '../src/telescope/pixel-scene-spawns';
import { clipCavernBackdrop } from '../src/telescope/scene-colors';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';

it('keeps untouched rock, carved air, and the solid fish cell distinct in the hourglass cavern', () => {
  const image = { width: 4, height: 1, data: new Uint8Array([
    0, 0, 0, 0,  0xff, 0x29, 0x74, 255,  0x99, 0xff, 0x2a, 255,  3, 222, 175, 255,
  ]) };
  const biome = 'snowcastle_cavern';
  expect(scanSceneSpawns(image, biome, [{color: 0x03deaf}, {color: 0xff2974}], true)).toEqual([
    {sourceBiome: biome, x: 1, y: 0, spawnFunctionIndex: 1},
    {sourceBiome: biome, x: 3, y: 0, spawnFunctionIndex: 0},
  ]);
  expect([...image.data]).toEqual([
    0, 0, 0, 0,  0, 0, 66, 255,  0, 0, 66, 255,  0x10, 0x43, 0x44, 255,
  ]);
  const art = { width: 4, height: 1, data: new Uint8ClampedArray(16).fill(255) };
  clipCavernBackdrop(art, { ...image, imgElement: image.data });
  expect([...art.data.filter((_, i) => i % 4 === 3)]).toEqual([0, 255, 255, 255]);
});

it('keeps retired callbacks, carved rooms, glass, and vertical fill distinct even without a spawn table', () => {
  const cell = (biome: string, name: string, rgb: number, callbacks?: {color: number}[]) => {
    const image = {width: 1, height: 1, data: new Uint8Array([rgb >> 16, rgb >> 8, rgb, 255])};
    expect(scanSceneSpawns(image, biome, callbacks, true, name)).toEqual([]);
    return [...image.data];
  };
  expect(cell('crypt', 'cathedral', 0xffabab, [{ color: 0xff0000 }])).toEqual([0, 0, 0, 0]);
  expect(cell('the_sky', 'cathedral', 0xffabab, [{ color: 0xff0000 }])).toEqual([255, 171, 171, 255]);
  expect(cell('general', 'cavern', 0x9dd0c0)).toEqual([0, 0, 66, 255]);
  expect(cell('general', 'cavern', 0xf0bbee)).toEqual([240, 187, 238, 255]);
  expect(cell('liquidcave', 'container_01', 0xee00ee)).toEqual([222, 225, 250, 255]);
});

it('preserves a submerged callback’s surrounding material without filling banks or mixed cells', () => {
  const sludge = 0x00ff33, marker = 0xff8000, fill = 0xf0bbee;
  const run = (pool: number, below: number, center = marker) => {
    const data = new Uint8Array(36);
    for (const [i, color] of [0, pool, 0, pool, center, pool, 0, below, 0].entries())
      if (color) data.set([color >> 16, color >> 8, color, 255], i * 4);
    expect(scanSceneSpawns({ data, width: 3, height: 3 }, 'coalmine', [{ color: marker }, { color: 0x00ff00 }], true))
      .toHaveLength(center ? 1 : 0);
    return [...data.slice(16, 20)];
  };
  expect(run(sludge, sludge)).toEqual([0, 255, 51, 255]);
  expect(run(fill, fill)).toEqual([240, 187, 238, 255]);
  expect(run(sludge, 0)).toEqual([0, 0, 0, 0]);
  expect(run(sludge, 0x2f554c)).toEqual([0, 0, 0, 0]);
  // The slime pit has a black pinhole and a submerged item on rock.
  expect(run(sludge, sludge, 0)).toEqual([0, 255, 51, 255]);
  expect(run(sludge, 0x353923, 0x00ff00)).toEqual([0, 255, 51, 255]);
  expect(run(sludge, 0x353923, 0)).toEqual([0, 0, 0, 0]);
  expect(run(sludge, 0, 0x00ff00)).toEqual([0, 0, 0, 0]);
});

for (const fork of ['noita-telescope', 'noita-telescope-vm']) {
  const folder = resolve(import.meta.dirname, '../lib', fork, 'js');
  it('matches ' + fork + ' for duplicate, transparent and background colours with clearing on and off', async () => {
    const read = (name: string) => readFileSync(resolve(folder, name + '.js'), 'utf8').replaceAll('\r\n', '\n');
    const scan = read('poi_scanner').match(/export function prescanPixelScene\([\s\S]*?\n\}/)![0];
    const lookup = read('spawn_functions').match(/export function getSpawnFunctionIndex\([\s\S]*?\n\}/)![0];
    const callbacks = [0x123456, 0, 0xffffff, 0x123456, 0x123457].map(color => ({ color }));
    const biome = 'coalmine';
    for (const clearSpawnPixels of [false, true]) {
      const ref = new Function('BIOME_SPAWN_FUNCTION_MAP', 'appSettings',
        (lookup + '\n' + scan).replaceAll('export function', 'function') + '\nreturn prescanPixelScene;')(
          { [biome]: callbacks }, { clearSpawnPixels });
      const image = { width: 3, height: 2, data: new Uint8ClampedArray([
        0x12,0x34,0x56,1, 0x12,0x34,0x57,0, 0x12,0x34,0x58,255,
        255,255,255,255, 0x12,0x34,0x57,255, 0,0,0,255,
      ]) };
      const actual = structuredClone(image);
      expect(scanSceneSpawns(actual, biome, callbacks, clearSpawnPixels)).toEqual(ref(image, biome));
      expect(actual.data).toEqual(image.data);
      expect(scanSceneSpawns(image, 'empty', undefined, clearSpawnPixels)).toEqual([]);
    }
    const { code } = await browserTelescopeSource(read('pixel_scene_generation'), resolve(folder, 'pixel_scene_generation.js'));
    expect(code).not.toContain('poi_scanner.js');
    expect(code).toContain('scanSceneSpawns');
  });
}
