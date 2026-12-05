import { describe, expect, it } from 'vitest';
import type { MatteRect } from '../src/sky/matte';
import { WeatherPaintArea } from '../src/sky/weather-runtime';

const view: MatteRect = {x: -256, y: -256, width: 832, height: 720, step: 2};
const terrain = (height: number) => ({
  left: view.x - 16,
  step: 4,
  heights: new Float32Array(view.width * view.step / 4 + 8).fill(height),
});

describe('visible weather bitmap', () => {
  it('transfers a shallow strip at the original raster density over solid ground', () => {
    const old = new WeatherPaintArea(view, terrain(Infinity), true);
    const shallow = new WeatherPaintArea(view, terrain(-96), true);
    expect(shallow.width).toBe(old.width);
    expect(shallow.scaleY).toBe(old.scaleY);
    expect(shallow.height / old.height).toBeLessThan(.13);
    const bottom = shallow.rect.y + shallow.rect.height * shallow.rect.step;
    expect(bottom).toBeGreaterThanOrEqual(-96 + 14);
    expect(bottom).toBeLessThan(-96 + 14 + 1 / old.scaleY);
    expect(shallow.rect.height * view.step * old.scaleY).toBeCloseTo(shallow.height, 8);
    expect(shallow.rect.y).toBe(view.y);
  });

  it('preserves the full raster when an open shaft or overscan column reaches the bottom', () => {
    const roof = terrain(-180);
    roof.heights[3] = Infinity; // immediately outside the view
    expect(new WeatherPaintArea(view, roof, false).rect.height).toBeLessThan(view.height);
    roof.heights[4] = Infinity; // first visible column
    const area = new WeatherPaintArea(view, roof, false);
    expect(area.rect).toEqual(view);
    expect(area.height).toBe(area.fullHeight);
  });

  it('includes fallen material below a ledge at the same world position and restores the air extent on eviction', () => {
    const native = {...view, width: 200, height: 150, step: 1};
    const area = new WeatherPaintArea(native, terrain(-230), false);
    const airHeight = area.height;
    area.includeDeposits(-128);
    expect(area.rect.y + area.rect.height).toBe(-128);
    expect(area.height).toBe(128);
    expect(area.scaleX).toBe(1);
    expect(area.scaleY).toBe(1);
    area.includeDeposits(4000);
    expect(area.rect).toEqual(native);
    area.includeDeposits(native.y);
    expect(area.height).toBe(airHeight);
  });
});
