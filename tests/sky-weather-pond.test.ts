import { afterEach, expect, it, vi } from 'vitest';
import { startingPrecipitation } from '../src/sky/start-state';
import { WeatherDeposits } from '../src/sky/weather-deposits';
import { RainParticles, type Roof } from '../src/sky/weather-particles';

// Same dimensions and initial grain as the Bartender still-water tank.
// Offset the world so the entrance pond straddles a 64-pixel patch boundary.
const box = { x: -137, y: 168, width: 22, height: 26, step: 1 };
const waterline = box.y + 12, floor = box.y + 24;
const wall = (x: number) => x === box.x || x === box.x + box.width - 1;
function pond(wet: boolean): Roof {
  return {
    left: box.x, step: 1, solid: new Uint8Array(box.width).fill(1),
    heights: Float32Array.from({ length: box.width }, (_, i) => wall(box.x + i) ? box.y : waterline),
    terrainAt: (x, y) => wall(x) || y >= waterline,
    waterAt: (x, y) => wet && !wall(x) && y >= waterline && y < floor,
  };
}

class Raster {
  data?: Uint8ClampedArray;
  getContext() {
    return { createImageData: (w: number, h: number) => ({ data: this.data = new Uint8ClampedArray(w * h * 4) }),
      putImageData() {} };
  }
}
function painted(field: WeatherDeposits) {
  const grains: number[] = [], water: number[] = [];
  const ctx = { drawImage(image: Raster, _dx: number, dy: number) {
    const pixels = image.data!;
    for (let i = 0; i < pixels.length / 4; i++) {
      const alpha = pixels[4 * i + 3], y = box.y + dy + Math.floor(i / 64);
      if (alpha === 255) grains.push(y);
      if (alpha === 160) water.push(y);
    }
  } };
  field.draw(ctx as unknown as OffscreenCanvasRenderingContext2D, box);
  return { grains, water };
}

afterEach(() => vi.unstubAllGlobals());

it.each(['snow', 'slush'] as const)('hands an airborne %s particle to the pond and conserves displaced water', type => {
  vi.stubGlobal('OffscreenCanvas', Raster);
  const settings = type === 'snow' ? startingPrecipitation(8, 0, new Date('2026-12-01T18:00Z'))! :
    startingPrecipitation(531094520, 0, new Date('2026-12-08T23:00Z'))!;
  expect(settings.type).toBe(type);
  for (const seed of [1, 17, 50, 99, 12345, 0xffffffff]) {
    const ground = pond(true), field = new WeatherDeposits(settings, seed);
    const flakes = new RainParticles(settings, box, ground, seed, box, field);
    flakes.count = 1;
    flakes.x[0] = box.x + 10; flakes.y[0] = waterline - 1; flakes.vy[0] = 90;
    flakes.tick(0, false);
    expect(flakes.count).toBe(0);
    expect(painted(field)).toEqual({ grains: [waterline - 1], water: [] });
    for (let tick = 0; tick < 600; tick++) field.tick();
    // Re-entering this part of the world retains both the grain and the
    // displaced water even when the captured reservoir crosses a tile seam.
    field.bind({ ...ground, left: 1000 }, { ...box, x: 1000 });
    field.bind(ground, box);
    const pixels = painted(field);
    expect(pixels.grains).toEqual([type === 'snow' ? floor - 1 : waterline - 1]);
    expect(pixels.water).toEqual(type === 'snow' ? [waterline - 1] : []);
  }
});

it('keeps ice, rock, and unidentified captured material solid', () => {
  vi.stubGlobal('OffscreenCanvas', Raster);
  const field = new WeatherDeposits(startingPrecipitation(8, 0, new Date('2026-12-01T18:00Z'))!);
  field.bind(pond(false), box);
  field.land(10, waterline - 1, box);
  for (let i = 0; i < 180; i++) field.tick();
  expect(painted(field)).toEqual({ grains: [waterline - 1], water: [] });
});
