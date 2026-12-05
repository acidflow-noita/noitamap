import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import {
  canWeatherStain, isWeatherMaterialId, isWeatherSandSupport, weatherBasePigmentRgb, weatherStainColor, weatherStainMode, weatherStainNeighbor,
  weatherStainOverlay,
} from '../src/sky/weather-native-stains';

type MaterialRecord = {
  id: string;
  cell_type: string;
  stainable: boolean;
  liquid_sand: boolean;
  liquid_sand_never_box2d: boolean;
  liquid_stains: number;
  liquid_stains_self: boolean;
  graphics: { color: string | null };
};
const materials: MaterialRecord[] = JSON.parse(
  readFileSync(new URL('../public/assets/full_materials.json', import.meta.url), 'utf8')
);
const byName = new Map(materials.map(record => [record.id, record]));

describe('weather contact staining', () => {
  it('matches every terrain ID and every precipitation material against the resolved game catalog', () => {
    for (const source of ['water', 'slush', 'slime', 'blood', 'snow', 'acid']) {
      const emitted = byName.get(source)!;
      expect(weatherStainMode(source)).toBe(emitted.liquid_stains);
      if (emitted.liquid_stains === 2) {
        expect(weatherBasePigmentRgb(source)).toBe(parseInt(emitted.graphics.color!, 16) & 0xffffff);
      }
      for (const [id, name] of MATERIAL_NAMES_BY_ID.entries()) {
        const target = byName.get(name)!;
        const eligible = emitted.liquid_stains !== 0 && target.stainable && (target.cell_type === 'solid' ||
          (target.cell_type === 'liquid' && (target.liquid_sand || (emitted.liquid_stains_self && source === name))));
        expect(canWeatherStain(source, id), `${source} on ${name}`).toBe(eligible);
        expect(canWeatherStain(source, target), `${source} on ${name} record`).toBe(eligible);
      }
    }
    for (const unknown of [undefined, -1, 32766, 4.5, NaN, 2 ** 32 + 5]) expect(canWeatherStain('slush', unknown)).toBe(false);
  });

  it('uses one gated RNG draw then chooses exactly one of left, right and below', () => {
    const skip = vi.fn(() => 94);
    expect(weatherStainNeighbor(0, skip)).toBe(-1);
    expect(skip).not.toHaveBeenCalled();
    expect(weatherStainNeighbor(2, skip)).toBe(-1);
    expect(skip).toHaveBeenCalledTimes(1);
    for (const direction of [0, 1, 2]) {
      const draws = vi.fn().mockReturnValueOnce(95 + 128).mockReturnValueOnce(direction + 6);
      expect(weatherStainNeighbor(2, draws)).toBe(direction);
      expect(draws).toHaveBeenCalledTimes(2);
    }
  });

  it('uses the settled sand support rule from the native slime update for each material ID', () => {
    for (const [id, name] of MATERIAL_NAMES_BY_ID.entries()) {
      const target = byName.get(name)!;
      expect(isWeatherMaterialId(id), name).toBe(id > 0);
      expect(isWeatherSandSupport(id), name).toBe(
        target.cell_type === 'liquid' && target.liquid_sand && !target.liquid_sand_never_box2d
      );
    }
    for (const unknown of [undefined, 0, -1, MATERIAL_NAMES_BY_ID.length, 32766]) {
      expect(isWeatherMaterialId(unknown)).toBe(false);
      expect(isWeatherSandSupport(unknown)).toBe(false);
    }
  });

  it('matches the native RGB rounding on successive contacts and preserves the original alpha', () => {
    const original = 0xffb28e61;
    let wet = original, slush = original;
    for (let i = 0; i < 4; i++) {
      wet = weatherStainColor(1, original, wet);
      slush = weatherStainColor(2, original, slush, 0x90b5ceff);
    }
    expect(wet).toBe(0xff9c7a53);
    expect(slush).toBe(0xffb2b2bd);
    expect(weatherStainColor(2, 0x80808080, 0x80808080, 0x90808080)).toBe(0x807f7f7f);
    expect(weatherStainColor(2, original, original, original)).toBe(original);
    expect(weatherStainColor(2, original, wet)).toBe(wet);
    expect(weatherStainColor(0, original, wet)).toBe(wet);
  });

  it('packs the approximate display overlay in RGBA byte order and bounds repeated wetting', () => {
    expect(weatherStainOverlay(1, 1)).toBe(0x08000000);
    expect(weatherStainOverlay(1, 255)).toBe(0x4c000000);
    expect(weatherStainOverlay(2, 1, 0xb5ceff)).toBe(0x33ffceb5);
    expect(weatherStainOverlay(2, 2, 0xb5ceff)).toBe(0x5cffceb5);
    expect(weatherStainOverlay(2, 1000, 0xb5ceff)).toBe(0xffffceb5);
    expect(weatherStainOverlay(2, 8)).toBe(0);
    expect(weatherStainOverlay(2, 0, 0xb5ceff)).toBe(0);
    expect(weatherStainOverlay(0, 8, 0xf4f4f3)).toBe(0);
  });
});
