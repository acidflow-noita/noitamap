import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { scanSceneSpawns } from '../src/telescope/pixel-scene-spawns';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';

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
