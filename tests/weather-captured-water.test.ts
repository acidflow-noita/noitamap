import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { hydrateBakedGeneration } from '../src/telescope/baked-generation';
import { decodePngToRgba } from '../src/telescope/png-decode';
import { SkyMatte } from '../src/sky/matte';
import type { SkyMode } from '../src/sky/modes';
import { startingPrecipitation } from '../src/sky/start-state';
import { addForegroundRoof, rainRoof, RainParticles, type RainTerrain } from '../src/sky/weather-particles';
import { weatherRuntime, type WeatherReply } from '../src/sky/weather-runtime';
import { WeatherSurface } from '../src/sky/weather-surface';
import { capturedWaterIn, weatherWaterId } from '../src/sky/weather-captured-water';

const seed = 531094520;
const local = { x: -192, y: 128, width: 128, height: 80, step: 1 };
const maps = { regular: 'biome_map', 'ng-plus': 'biome_map_newgame_plus', nightmare: 'biome_map_nightmare' };
function terrain(mode: SkyMode): RainTerrain {
  const file = new URL(`../lib/noita-telescope-vm/data/biome_maps/${maps[mode]}.png`, import.meta.url);
  const bytes = readFileSync(file), { width, height, data } = decodePngToRgba(Uint8Array.from(bytes).buffer);
  const pixels = Uint32Array.from({ length: width * height }, (_, i) =>
    0xff000000 | data[i * 4] << 16 | data[i * 4 + 1] << 8 | data[i * 4 + 2]);
  const hydrated = hydrateBakedGeneration([{ version: 1, seed, ngPlus: Number(mode === 'ng-plus'),
    isNGP: mode === 'ng-plus', gameMode: mode === 'nightmare' ? 'nightmare' : 'normal',
    worldSize: width, worldCenter: width / 2, parallelWorlds: [0], biomeDataW: width,
    biomeDataH: height, biomeDataPixels: Buffer.from(pixels.buffer).toString('base64'),
    poisByPW: {}, pixelScenesByPW: {} }]);
  return { capture: mode, pixels: hydrated.biomeData.pixels, width: hydrated.worldSize };
}
function matte(mode: SkyMode) {
  const load = (suffix: string) => Uint8Array.from(gunzipSync(
    readFileSync(new URL(`../src/sky/${mode}-matte${suffix}.bin`, import.meta.url)))).buffer;
  return new SkyMatte(load(''), async () => load('-fine'));
}

describe('native ordinary-water contact', () => {
  it.each([['regular', 180], ['ng-plus', 175], ['nightmare', 178]] as const)(
    'reads the %s pond through baked generation hydration, the real sky matte and worker contact requests', async (mode, top) => {
      expect(MATERIAL_NAMES_BY_ID[weatherWaterId]).toBe('water');
      const map = terrain(mode), mask = matte(mode);
      const replies: WeatherReply[] = [];
      const refine = vi.spyOn(WeatherSurface.prototype, 'refine');
      // Rendering and ticking are independent of source lookup.
      const draw = vi.spyOn(RainParticles.prototype, 'draw').mockImplementation(() => {});
      const warm = vi.spyOn(RainParticles.prototype, 'warm').mockImplementation(() => {});
      const runtime = weatherRuntime({ type: 'weather-init', seed, terrain: map, metrics: false,
        settings: startingPrecipitation(seed, 0, new Date('2026-12-08T23:00:00Z'))!,
        canvas: { getContext: () => ({ setTransform() {} }), transferToImageBitmap: () => ({}) } as unknown as OffscreenCanvas },
        Promise.resolve(mask), r => replies.push(r));
      try {
        await runtime.setView({ type: 'weather-view', view: local, id: 1, still: true, gameFrame: 0 });
        expect(replies.at(-1)?.weather).toBe('foreground');
        await runtime.setForeground({ type: 'weather-foreground', id: 1 });
        expect(replies.at(-1)?.contacts?.length).toBeGreaterThan(0);
        await runtime.setForeground({ type: 'weather-foreground', id: 1 });
        const roof = refine.mock.results.at(-1)!.value;
        expect(roof.contactAt(-127, top - 1)).toBe(0);
        expect(roof.contactAt(-127, top)).toBe(3);
        for (const [x, y] of [[-127, 181], [-122, 184], [-127, 185]]) {
          expect(roof.terrainAt(x, y)).toBe(true);
          expect(roof.terrainAt(x + 0.75, y + 0.25)).toBe(true);
          expect(roof.waterAt(x, y)).toBe(true);
          expect(roof.materialAt(x, y)).toBe(weatherWaterId);
          expect(roof.contactAt(x, y)).toBe(3);
        }
        expect(roof.contactAt(-127, 186)).toBe(1);
        expect(roof.waterAt(-55, 46)).not.toBe(true);
        expect(roof.contactAt(-100000, 181)).toBeUndefined();
      } finally {
        runtime.stop(2); refine.mockRestore(); warm.mockRestore(); draw.mockRestore();
      }
    });

  it('keeps water-only pool cells tied to the correct mode, world, and active biome', () => {
    for (const mode of Object.keys(maps) as SkyMode[]) {
      const map = terrain(mode);
      const row = mode === 'nightmare' ? 7 : 5, y = row * 512 + 390;
      for (const pw of [-1, 0, 1]) {
        const offset = pw * map.width * 512;
        const water = capturedWaterIn(map, { x: offset - 600, y: y - 20, width: 240, height: 100, step: 1 })!;
        expect(water(offset - 540, y)).toBe(true);
        expect(water(offset - 540, y - 20)).toBeUndefined();
        if (pw) expect(capturedWaterIn(map, { ...local, x: offset - 192 })).toBeUndefined();
      }
      const pond = capturedWaterIn(map, local)!;
      map.pixels[14 * map.width + map.width / 2 - 1] = 0;
      expect(pond(-127, 181)).toBeUndefined();
    }
  });

  it('lets active generated terrain and later foreground override the captured pond', () => {
    const map = terrain('regular');
    const rect = { x: -128, y: 128, width: 64, height: 64, step: 1 };
    const sample = (x: number, y: number) => {
      if (y < 180) return 0;
      return x === -127 ? MATERIAL_NAMES_BY_ID.indexOf('lava') : weatherWaterId;
    };
    const broad = rainRoof(rect, rect, null, map, sample)!;
    const surface = new WeatherSurface(map);
    const rgba = new Uint8ClampedArray(64 * 64 * 4);
    rgba[(53 * 64 + 2) * 4 + 3] = 1;
    addForegroundRoof(broad, rect, rect, rgba);
    surface.store(rect, null, rgba, sample);
    const roof = surface.refine(broad, [{ x: -2, y: 2 }]);
    expect(roof.waterAt?.(-127, 181)).toBe(false);
    expect(roof.contactAt?.(-127, 181)).toBe(1);
    expect(roof.waterAt?.(-126, 181)).toBeUndefined();
    expect(roof.contactAt?.(-126, 181)).toBe(1);
    expect(roof.contactAt?.(-125, 181)).toBe(3);
    expect(roof.contactAt?.(-125, 179)).toBe(0);
  });
});
