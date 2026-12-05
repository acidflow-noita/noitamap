import { describe, expect, it } from 'vitest';
import { createNativeMovement, precipitationMaterials, type NativeMovementHost, type NativeWeatherCell } from '../src/sky/weather-native-movement';

// Unmodified x86, Noita a0d9f9ca. Data below are selected cases from Bartender
// 1d61c171, tests/fixtures/noita-liquid-{world,rules}.json.
function cell(x: number, y: number, vertical = 0, horizontal = 0): NativeWeatherCell {
  return { x, y, vertical: Math.fround(vertical), horizontal: Math.fround(horizontal), motion: 3, idle: 0 };
}

function checkStream(movement: {nextInt(): number}, after: number) {
  let state = after;
  for (let i = 0; i < 3; i++) {
    state = (Math.imul(state, 214013) + 2531011) >>> 0;
    expect(movement.nextInt()).toBe((state >>> 16) & 32767);
  }
}

const tank: NativeMovementHost = {
  occupancy(x, y) {
    if (x < 0 || y < 0 || x >= 20 || y >= 20) return -1;
    return x === 0 || y === 0 || x === 19 || y === 19 ? 1 : 0;
  }
};

describe('native movement for deposited weather', () => {
  it.each([
    {name: 'free-fall', start: cell(10, 3), seed: 1,
      end: {x: 10, y: 4, vertical: .375, horizontal: 0, motion: 1}, rng: 1},
    {name: 'fast-fall', start: cell(10, 3, 4.5), seed: 17,
      end: {x: 10, y: 6, vertical: 4.875, horizontal: 0, motion: 8}, rng: 1743419155},
    {name: 'left-wall-flow', start: cell(1, 18, 0, .9), seed: 1,
      end: {x: 4, y: 18, vertical: 0, horizontal: .9215999841690063, motion: 2}, rng: 415139642},
    {name: 'right-wall-flow', start: cell(18, 18, 0, -.9), seed: 17,
      end: {x: 15, y: 18, vertical: 0, horizontal: -.9215999841690063, motion: 2}, rng: 3346626085}
  ])('matches captured water update $name', ({start, seed, end, rng}) => {
    const movement = createNativeMovement('rain', seed, tank);
    movement.step(start);
    expect(start).toEqual({...end, idle: 0});
    checkStream(movement, rng);
  });

  it('spills down the near corner of an eight-cell water shelf', () => {
    const source = cell(8, 17);
    const movement = createNativeMovement('rain_heavy', 17, {
      occupancy(x, y) { return y === 18 && x >= 1 && x <= 8 ? 2 : tank.occupancy(x, y); }
    });
    movement.step(source);
    expect(source).toEqual({x: 9, y: 18, vertical: 0, horizontal: 1, motion: 1, idle: 0});
    checkStream(movement, 1334513748);
  });

  it('keeps the center of the original settled pool in its cell', () => {
    // pool-surface-17 from the full-function replay. The other surface cells
    // need their own updates. This one has no local opening.
    const source = cell(10, 15);
    const movement = createNativeMovement('water', 17, {
      occupancy(x, y) { return x >= 1 && x <= 18 && y >= 15 && y <= 18 ? 2 : tank.occupancy(x, y); }
    });
    movement.step(source);
    expect(source).toEqual({x: 10, y: 15, vertical: 0, horizontal: 0, motion: 3, idle: 1});
    checkStream(movement, 3149533817);
  });

  it.each([
    // Starting seeds put the game RNG on each captured viscosity input after
    // the prior wall probe (also a side-preference draw in the slime branch).
    {gateSeed: 81, snowSeed: 1663275558, slushSeed: 30130911, snowSlides: true, slushSlides: false, after: 19866064},
    {gateSeed: 220, snowSeed: 930044749, slushSeed: 3585803218, snowSlides: false, slushSlides: true, after: 49613871},
    {gateSeed: 11, snowSeed: 2619610344, slushSeed: 2812563273, snowSlides: false, slushSlides: true, after: 4885154},
    {gateSeed: 96, snowSeed: 1151563297, slushSeed: 661028918, snowSlides: true, slushSlides: false, after: 23076259}
  ])('uses the distinct native snow/slush slope gates at stream state $gateSeed', row => {
    // Signed world coordinates also exercise off-origin sparse hosts.
    const host: NativeMovementHost = {occupancy: (x, y) => x === -4 && y === -20 ? 1 : 0};
    for (const type of ['snow', 'slush'] as const) {
      const source = cell(-4, -21);
      const slides = type === 'snow' ? row.snowSlides : row.slushSlides;
      const movement = createNativeMovement(type, type === 'snow' ? row.snowSeed : row.slushSeed, host);
      movement.step(source);
      expect([source.x, source.y, source.motion]).toEqual(slides ? [-5, -20, 1] : [-4, -21, 3]);
      checkStream(movement, row.after);
    }
  });

  it('uses the resolved weather material data rather than the falling particle speed', () => {
    expect(Object.keys(precipitationMaterials).sort()).toEqual(['acid','blood','slime','slush','snow','water']);
    expect(precipitationMaterials.water).toMatchObject({gravity: 1.5, branch: 'liquid', stains: 1});
    expect(precipitationMaterials.snow).toMatchObject({gravity: Math.fround(.6), branch: 'sand', stains: 0});
    expect(precipitationMaterials.slush).toMatchObject({gravity: .5, branch: 'slime', stains: 2});
    expect(precipitationMaterials.acid.stains).toBe(0);
  });
});
