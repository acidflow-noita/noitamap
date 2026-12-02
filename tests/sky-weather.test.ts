import { describe, expect, it, vi } from 'vitest';
import { precipitationWind, startingPrecipitation } from '../src/sky/start-state';
import { particleLimit, rainRoof, RainParticles, weatherMaskRect } from '../src/sky/weather-particles';
import { weatherView } from '../src/sky/weather-layer';
import type { MatteRect } from '../src/sky/matte';

const date = new Date('2026-12-01T18:00:00Z');
const map = { width: 70, pixels: new Uint32Array(70 * 48) };
const view: MatteRect = { x: 0, y: -130, width: 240, height: 190, step: 1 };
const area = weatherMaskRect(view);
const sky = new Uint8Array(area.width * area.height).fill(255);
const roof = { left: -512, step: 1, heights: new Float32Array(1536).fill(0) };

describe('seeded precipitation', () => {
  it.each([
    [8, 'snow', 2, true, -1], [33, 'slush', 3, false, 14400],
    [63, 'rain', 6, true, 14400], [93, 'rain_heavy', 15, true, 7200],
    [13743, 'blood', undefined, true, 7200], [21361, 'acid', undefined, true, 7200],
    [118493, 'slime', undefined, true, 7200],
  ] as const)('uses the game’s weather and configuration for seed %i', (seed, type, count, long, duration) => {
    const rain = startingPrecipitation(seed, 0, date);
    expect(rain).toMatchObject({ type, long, duration });
    if (count !== undefined) expect(rain!.perTick).toBe(count);
    expect(rain!.liquid).toBe(!['slush', 'snow'].includes(type));
  });
  it('uses the start hour and NG+ count with the game’s independent snow roll', () => {
    expect(startingPrecipitation(7, 1, date)).toEqual(startingPrecipitation(8, 0, date));
    expect(startingPrecipitation(8, 0, new Date('2026-06-01T18:00Z'))?.type).not.toBe('snow');
    expect(startingPrecipitation(42, 0, date)).toBeNull();
  });
  it.each([[42, -.0790065303444862], [786433191, .14472433924675],
    [1042209067, -.255400955677032], [420807399, .352472543716431],
    [4294967295, .0376485027372837]])('uses native frame-300 wind for %i', (seed, value) => {
    expect(precipitationWind(seed)(300)).toBeCloseTo(value, 7);
  });
  it('rejects underground and out-of-range sky, keeps an ultrawide frame bounded', () => {
    expect(weatherView(0, 512, 900, 600)).toBeNull();
    expect(weatherView(0, -36000, 900, 600)).toBeNull();
    const huge = weatherView(-3000, -241, 5200, 1440)!;
    expect(huge.width * huge.height).toBeLessThan(221000);
    expect(weatherMaskRect(huge).width).toBeLessThan(515);
  });
  it('clips the entire column below an authored roof, also when that roof is off screen', () => {
    const pixels = sky.slice();
    const row = Math.floor((-210 - area.y) / area.step);
    pixels.fill(0, row * area.width, (row + 1) * area.width);
    expect(rainRoof(view, area, pixels, map)).toBeNull();
    expect(rainRoof(view, area, null, map)).toBeNull();
    const mask = pixels.slice();
    mask[row * area.width + Math.floor((60 - area.x) / area.step)] = 255;
    const open = rainRoof(view, area, mask, map)!;
    expect(open.heights[Math.floor((50 - open.left) / open.step)]).toBeLessThanOrEqual(-210);
    expect(open.heights[Math.floor((60 - open.left) / open.step)]).toBeGreaterThan(0);
  });
  it('honors dry biome IDs across parallel worlds and the actual NG+ replacement terrain', () => {
    const desert = { ...map, pixels: map.pixels.map(() => 0xffcc9944) };
    for (const offset of [-35840, 0, 35840])
      expect(rainRoof({ ...view, x: view.x + offset }, { ...area, x: area.x + offset }, sky, desert)).toBeNull();
    const real = rainRoof(view, area, null, map, (_x, y) => y >= -65 ? 1 : 0)!;
    expect(Math.abs(real.heights[30] + 65)).toBeLessThanOrEqual(area.step);
  });
  it('warms with visible particles, stays bounded and never crosses a roof', () => {
    const drops = new RainParticles(startingPrecipitation(93, 0, date)!, view, roof, 93);
    drops.warm(0.12, 300);
    expect(Array.from(drops.y.subarray(0, drops.count)).some(y => y > view.y)).toBe(true);
    for (let i = 0; i < 600; i++) drops.tick(.12);
    expect(drops.count).toBeGreaterThan(0);
    expect(drops.count).toBeLessThanOrEqual(particleLimit);
    expect(Math.max(...drops.y.subarray(0, drops.count))).toBeLessThan(0);
    for (let i = 0; i < 780; i++) drops.tick(.12, false);
    expect(drops.count).toBe(0);
  });
});

describe('worker camera lifecycle', () => {
  it('never presents a late roof from a camera that has already moved', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    let finish!: (a: Uint8Array) => void;
    const mask = { raster: () => new Promise<Uint8Array>(resolve => { finish = resolve; }) };
    const replies: unknown[] = [];
    const runtime = weatherRuntime({ type: 'weather-init', canvas: { getContext: () => ({}) } as unknown as OffscreenCanvas,
      settings: startingPrecipitation(63, 0, date)!, terrain: map, seed: 63, metrics: false },
      Promise.resolve(mask as any), r => replies.push(r));
    const task = runtime.setView({ type: 'weather-view', view, id: 3, still: false, gameFrame: 300 });
    await Promise.resolve();
    runtime.stop(4);
    finish(sky);
    await task;
    expect(replies).toEqual([]);
  });
  it('preserves the run duration after zooming back in without sampling any terrain', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    const settings = startingPrecipitation(93, 0, date)!;
    const replies: unknown[] = [];
    const runtime = weatherRuntime({ type: 'weather-init', canvas: { getContext: () => ({}) } as unknown as OffscreenCanvas,
      settings, terrain: map, seed: 93, metrics: false }, Promise.resolve({} as any), r => replies.push(r));
    await runtime.setView({ type: 'weather-view', view, id: 9, still: false, gameFrame: settings.duration });
    expect(replies).toEqual([{ weather: 'finished', id: 9 }]);
  });
  it('keeps one frame when drawing exceeds the animation budget', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    let ms = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ms);
    const ctx = { clearRect: () => { ms += 12; }, fillRect: () => {} };
    const replies: { weather: string }[] = [];
    try {
      const runtime = weatherRuntime({ type: 'weather-init', canvas: { getContext: () => ctx } as unknown as OffscreenCanvas,
        settings: startingPrecipitation(63, 0, date)!, terrain: map, seed: 63, metrics: false },
        Promise.resolve({ raster: async () => sky } as any), r => replies.push(r));
      await runtime.setView({ type: 'weather-view', view, id: 10, still: false, gameFrame: 300 });
      expect(replies.map(r => r.weather)).toEqual(['still']);
      runtime.stop(11);
    } finally { clock.mockRestore(); }
  });
});
