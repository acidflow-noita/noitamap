import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { SkyMatte } from '../src/sky/matte';
import type { SkyMode } from '../src/sky/modes';
import { weatherCaptureAir } from '../src/sky/weather-backdrops';
import { addForegroundRoof, rainRoof, type RainTerrain } from '../src/sky/weather-particles';
import { WeatherSurface } from '../src/sky/weather-surface';

function loadMatte(mode: SkyMode) {
  function read(suffix: string) {
    return Uint8Array.from(gunzipSync(readFileSync(new URL(`../src/sky/${mode}-matte${suffix}.bin`, import.meta.url)))).buffer;
  }
  return new SkyMatte(read(''), async () => read('-fine'));
}

const modes = [
  { mode: 'regular', width: 70, player: [227, -94] },
  { mode: 'ng-plus', width: 64, player: [226, -102] },
  { mode: 'nightmare', width: 64, player: [228, -83] },
] as const;

describe('physical weather contacts at the starting tablets', () => {
  for (const { mode, width, player } of modes) {
    it(`opens the backdrop and the capture's player in ${mode} while retaining ground in each world`, async () => {
      const matte = loadMatte(mode);
      const map: RainTerrain = { width, capture: mode, pixels: new Uint32Array(width * 48) };
      map.pixels[13 * width + width / 2] = 0x208080;
      for (const pw of [-1, 0, 1]) {
        const x = pw * width * 512;
        const rect = { x: x + 192, y: -128, width: 128, height: 64, step: 1 };
        const raw = (await matte.raster(rect))!;
        const index = (u: number, v: number) => (v - rect.y) * rect.width + u - 192;
        expect(raw[index(250, -115)]).toBe(0);
        if (pw === 0) expect(raw[index(player[0], player[1])]).toBe(0);
        const alpha = weatherCaptureAir(raw, rect, map);
        const broad = rainRoof(rect, rect, alpha, map)!;
        const surface = new WeatherSurface(map);
        surface.store(rect, alpha);
        const native = surface.refine(broad, [{ x: rect.x / 64, y: -2 }, { x: rect.x / 64 + 1, y: -2 }]);
        for (const roof of [broad, native]) {
          for (const [u, v] of [player, [226, -78], [226, -79], [215, -78], [250, -115], [245, -95]]) {
            expect(roof.terrainAt?.(x + u, v)).toBe(false);
            expect(roof.contactAt?.(x + u, v)).toBe(0);
            expect(roof.materialAt?.(x + u, v)).toBeUndefined();
            expect(roof.stainBaseAt?.(x + u, v)).toBeUndefined();
          }
          expect(roof.heights[250 - 192]).toBe(-76);
          expect(roof.terrainAt?.(x + 250, -76)).toBe(true);
          expect(roof.terrainAt?.(x + 205, -73)).toBe(true);
        }
        // A genuine generated foreground cell can still replace the open
        // backdrop. Even a translucent material occupies the physical grid.
        const foreground = new Uint8ClampedArray(4 * rect.width * rect.height);
        foreground[4 * index(250, -115) + 3] = 1;
        addForegroundRoof(broad, rect, rect, foreground);
        surface.store(rect, alpha, foreground);
        const detailed = surface.refine(broad, [{ x: rect.x / 64, y: -2 }]);
        expect(broad.heights[250 - 192]).toBe(-115);
        expect(detailed.terrainAt?.(x + 250, -115)).toBe(true);

        const coarse = { x: x + 248, y: -112, width: 1, height: 1, step: 4 };
        expect(weatherCaptureAir(await matte.raster(coarse), coarse, map)?.[0]).toBe(255);
      }
    });
  }
});
