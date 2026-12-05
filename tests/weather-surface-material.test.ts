import { describe, expect, it } from 'vitest';
import { MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { addForegroundRoof, rainRoof, type RainTerrain, type Roof } from '../src/sky/weather-particles';
import { WeatherSurface } from '../src/sky/weather-surface';
import entrance from '../src/sky/weather-entrance-materials.json';
import { weatherStainColor } from '../src/sky/weather-native-stains';

const rect = { x: -64, y: -64, width: 64, height: 64, step: 1 };
const map = { width: 2, pixels: new Uint32Array(48 * 2).fill(0x123456) };
const material = MATERIAL_NAMES_BY_ID.indexOf('rock_static_wet');
const positions = [{ x: -1, y: -1 }];

describe('weather contact material identity', () => {
  it('uses the native terrain material only where the visible contact still belongs to it', () => {
    const surface = new WeatherSurface();
    const alpha = new Uint8Array(64 * 64).fill(255);
    const rgba = new Uint8ClampedArray(64 * 64 * 4);
    alpha[0] = 0;                 // Captured rock without a material ID.
    rgba[2 * 4 + 3] = 1;          // Foreground covers the verified material here.
    const highId = MATERIAL_NAMES_BY_ID.length - 1;
    const ids = [undefined, highId, highId, 0, 0x7ffe];
    surface.store(rect, alpha, rgba, (x, y) => y === -64 ? ids[x + 64] : undefined);
    const broad: Roof = { left: -64, step: 8, heights: new Float32Array(8), materialAt: () => material };
    const roof = surface.refine(broad, positions);
    expect(roof.terrainAt?.(-64, -64)).toBe(true);
    expect(roof.materialAt?.(-64, -64)).toBeUndefined();
    expect(roof.materialAt?.(-62.9, -63.8)).toBe(highId);
    expect(roof.materialAt?.(-62, -64)).toBeUndefined();
    expect(roof.terrainAt?.(-61, -64)).toBe(false);
    expect(roof.materialAt?.(-61, -64)).toBeUndefined();
    expect(roof.materialAt?.(-60, -64)).toBeUndefined();
    expect(roof.materialAt?.(1, 0)).toBe(material);
  });

  it('keeps capture-only contacts usable without claiming material IDs', () => {
    const surface = new WeatherSurface();
    surface.store(rect, new Uint8Array(64 * 64));
    const roof = surface.refine({ left: -64, step: 2, heights: new Float32Array(32) }, positions);
    expect(roof.terrainAt?.(-22, -34)).toBe(true);
    expect(roof.materialAt).toBeUndefined();
  });

  it('rejects coarse samples and suppresses a confirmed ID under later foreground artwork', () => {
    const sample = (_x: number, y: number) => y >= -44 ? material : 0;
    const roof = rainRoof(rect, rect, null, map, sample)!;
    expect(roof.materialAt?.(-50, -44)).toBe(material);
    expect(roof.materialAt?.(-50, -45)).toBeUndefined();
    expect(roof.materialAt?.(-65, -44)).toBeUndefined();
    const rgba = new Uint8ClampedArray(64 * 64 * 4);
    rgba[(20 * 64 + 14) * 4 + 3] = 1;
    addForegroundRoof(roof, rect, rect, rgba);
    expect(roof.materialAt?.(-50, -44)).toBeUndefined();
    expect(roof.materialAt?.(-51, -44)).toBe(material);
    const coarse = { ...rect, step: 2, width: 32, height: 32 };
    expect(rainRoof(rect, coarse, null, map, sample)?.materialAt).toBeUndefined();
  });

  it('recovers each captured entrance surface, its dry native ARGB and its actual displayed ARGB', () => {
    const terrain: RainTerrain = { width: 70, pixels: new Uint32Array(70 * 48), capture: 'regular' };
    terrain.pixels[13 * 70 + 35] = 0x208080;
    function entranceRoof(offset: number, coverage?: Uint8ClampedArray, tileX = 128, y = -64) {
      const surface = new WeatherSurface(terrain), x = offset + tileX;
      surface.store({ ...rect, x, y }, new Uint8Array(64 * 64), coverage);
      return surface.refine({ left: x, step: 1, heights: new Float32Array(64) }, [{ x: x / 64, y: y / 64 }]);
    }
    const soil = MATERIAL_NAMES_BY_ID.indexOf('soil'), moss = MATERIAL_NAMES_BY_ID.indexOf('moss');
    const roof = entranceRoof(0);
    expect(roof.materialAt?.(150, -48)).toBe(soil);
    expect(roof.stainBaseAt?.(150, -48)).toMatchObject({ original: 0xff27282d, current: 0xff15161e });
    expect(roof.materialAt?.(128, -41)).toBe(moss);
    expect(roof.stainBaseAt?.(128, -41)).toMatchObject({ original: 0xff617d3c, current: 0xff567036 });
    expect(roof.stainBaseAt?.(164, -50)).toMatchObject({ original: 0xff232018, current: 0xff232018 });
    expect(roof.stainBaseAt?.(151, -48)).toBeUndefined();
    const spawnGround = entranceRoof(0, undefined, 192, -128);
    expect(spawnGround.materialAt?.(225, -76)).toBe(soil);
    expect(spawnGround.stainBaseAt?.(225, -76)).toMatchObject({ original: 0xff232018, current: 0xff14140a });
    expect(spawnGround.materialAt?.(226, -76)).toBe(moss);
    expect(spawnGround.stainBaseAt?.(226, -76)).toMatchObject({ original: 0xff6e8c3b, current: 0xff6e8c3b });
    for (const offset of [-35840, 35840]) {
      expect(entranceRoof(offset).stainBaseAt?.(offset + 150, -48))
        .toMatchObject({ original: 0xff27282d, current: 0xff27282d });
    }
    const cover = new Uint8ClampedArray(64 * 64 * 4);
    cover[((-48 + 64) * 64 + 150 - 128) * 4 + 3] = 1;
    const occluded = entranceRoof(0, cover);
    expect(occluded.materialAt?.(150, -48)).toBeUndefined();
    expect(occluded.stainBaseAt?.(150, -48)).toBeUndefined();
    const tile = { ...rect, x: 128 };
    addForegroundRoof(roof, tile, tile, cover);
    expect(roof.stainBaseAt?.(150, -48)).toBeUndefined();
    expect(roof.materialAt?.(128, -41)).toBe(moss);
    expect(entranceRoof(2 * 35840).stainBaseAt).toBeUndefined();
    for (const mode of ['ng-plus', 'nightmare'] as const) {
      terrain.capture = mode;
      expect(entranceRoof(0).materialAt).toBeUndefined();
      expect(entranceRoof(0).stainBaseAt).toBeUndefined();
    }
    terrain.capture = 'regular';
    terrain.pixels[13 * 70 + 35] = 0;
    expect(entranceRoof(0).stainBaseAt).toBeUndefined();
  });

  it('matches every captured entrance color to whole native water contacts on its original texel', () => {
    for (const [, original, display] of entrance.samples) {
      const dry = (0xff000000 | original) >>> 0, captured = (0xff000000 | display) >>> 0;
      let color = dry;
      for (let i = 0; i < 255 && color !== captured; i++) {
        const next = weatherStainColor(1, dry, color);
        if (next === color) break;
        color = next;
      }
      expect(color).toBe(captured);
    }
  });
});
