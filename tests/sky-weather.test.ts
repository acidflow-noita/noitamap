import { describe, expect, it, vi } from 'vitest';
import { precipitationWind, startingPrecipitation } from '../src/sky/start-state';
import { addForegroundRoof, particleLimit, rainRoof, RainParticles, weatherMaskRect } from '../src/sky/weather-particles';
import { bufferedWeatherView, coversWeatherView, weatherView } from '../src/sky/weather-layer';
import { weatherForeground } from '../src/sky/weather-foreground';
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
  it('uses the native camera-top depth gate and keeps the sampled area bounded', () => {
    expect(weatherView(0, -20736, 900, 600)).not.toBeNull();
    expect(weatherView(0, 1499, 900, 600)).not.toBeNull();
    expect(weatherView(0, 1500, 900, 600)).toBeNull();
    expect(weatherView(0, 22000, 900, 600)).toBeNull();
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
  it('extends dry top-row biomes into Heaven and wraps them into parallel worlds', () => {
    const pixels = map.pixels.slice();
    pixels[map.width / 2] = 0xff3d3d3d;
    for (const x of [-35840, 0, 35840]) {
      const rect = { x, y: -20736, step: 2, width: 512, height: 2 };
      const roof = rainRoof(rect, rect, new Uint8Array(1024).fill(255), { width: map.width, pixels })!;
      expect(roof.heights[255]).toBe(rect.y);
      expect(roof.heights[256]).toBe(rect.y + 4);
    }
  });
  it('stops at translucent generated cloud and snow while keeping open shafts and captured roofs', () => {
    const rect = { x: -1536, y: -20992, step: 2, width: 4, height: 4 };
    const roof = { left: rect.x, step: 2, heights: Float32Array.of(-20984, -20984, -20984, -20990) };
    const rgba = new Uint8ClampedArray(4 * 4 * 4);
    rgba[(4 + 0) * 4 + 3] = 127;
    rgba[(8 + 1) * 4 + 3] = 1;
    rgba[(12 + 3) * 4 + 3] = 255;
    expect(addForegroundRoof(roof, rect, rect, rgba)).toBe(true);
    expect(Array.from(roof.heights)).toEqual([-20990, -20988, -20984, -20990]);
    expect(addForegroundRoof(roof, { ...rect, y: -20984 }, rect, rgba)).toBe(false);
  });
  it.each([8, 63])('blocks a windblown particle crossing a one-column ledge on seed %i', seed => {
    const ledge = { left: 0, step: 2, heights: Float32Array.of(100, 0, 100) };
    const drops = new RainParticles(startingPrecipitation(seed, 0, date)!, view, ledge, seed);
    for (const [x, vx] of [[1, 240], [5, -240]]) {
      drops.count = 1;
      drops.x[0] = x; drops.y[0] = 1; drops.vx[0] = vx; drops.vy[0] = 0;
      drops.tick(0, false);
      expect(drops.count).toBe(0);
    }
  });
  it('warms with visible particles, stays bounded and never crosses a roof', () => {
    const drops = new RainParticles(startingPrecipitation(93, 0, date)!, view, roof, 93);
    drops.warm(0.12);
    expect(Array.from(drops.y.subarray(0, drops.count)).some(y => y > view.y)).toBe(true);
    for (let i = 0; i < 600; i++) drops.tick(.12);
    expect(drops.count).toBeGreaterThan(0);
    expect(drops.count).toBeLessThanOrEqual(particleLimit);
    expect(Math.max(...drops.y.subarray(0, drops.count))).toBeLessThan(0);
    for (let i = 0; i < 780; i++) drops.tick(.12, false);
    expect(drops.count).toBe(0);
  });
  it('stops a drop when its stored position rounds onto a Heaven roof', () => {
    const floor = -20736;
    const localView = { x: 0, y: floor - 32, width: 10, height: 64, step: 1 };
    const drops = new RainParticles(startingPrecipitation(63, 0, date)!, localView,
      { left: 0, step: 1, heights: Float32Array.of(floor) }, 63);
    drops.count = 1;
    drops.y[0] = floor - 1 / 512;
    drops.vy[0] = 0.09;
    drops.tick(0, false);
    expect(drops.count).toBe(0);
  });
});

describe('weather during navigation', () => {
  it('waits for seed terrain and accepts confirmed empty terrain', async () => {
    const source = { __seededSkyOverview: true };
    const item = { source, getBoundsNoRotate: () => ({ ...view, width: 2048, height: 2048 }) };
    const viewer = { world: { getItemCount: () => 1, getItemAt: () => item } };
    const signal = new AbortController().signal;
    await expect(weatherForeground(viewer, view, signal)).rejects.toThrow('Waiting for seed terrain');
    Object.assign(source, { readWeatherTerrain: vi.fn(() => undefined) });
    await expect(weatherForeground(viewer, view, signal)).resolves.toBeUndefined();
  });
  it('keeps world positions, velocities and previous positions across a pan and zoom', () => {
    const drops = new RainParticles(startingPrecipitation(63, 0, date)!, view, roof, 63);
    drops.warm(-0.25);
    drops.tick(-0.25, false);
    const i = drops.x.subarray(0, drops.count).findIndex((x, i) => x > 50 && x < 150 && drops.y[i] < -30);
    expect(i).toBeGreaterThanOrEqual(0);
    const position = [drops.x[i], drops.y[i], drops.prevX[i], drops.vx[i]];
    drops.move({ x: 32, y: -150, width: 180, height: 140, step: 2 }, roof, -0.25);
    const kept = drops.x.subarray(0, drops.count).findIndex((x, i) => x === position[0] && drops.y[i] === position[1]);
    expect(kept).toBeGreaterThanOrEqual(0);
    expect([drops.prevX[kept], drops.vx[kept]]).toEqual(position.slice(2));
    expect(drops.vx[kept]).toBeLessThan(0);
  });
  it('tilts a streak forward after a drift of less than half a world pixel', () => {
    const drops = new RainParticles(startingPrecipitation(63, 0, date)!, view, roof, 63);
    drops.count = 1;
    drops.prevX[0] = 100.6; drops.x[0] = 100.2;
    drops.prevY[0] = -24; drops.y[0] = -20;
    const ctx = { clearRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), closePath: vi.fn(), fill: vi.fn() };
    drops.draw(ctx as any);
    const [startX, startY] = ctx.moveTo.mock.calls[0], [endX, endY] = ctx.lineTo.mock.calls[0];
    expect(startX - endX).toBeGreaterThan(.45);
    expect(endY - startY).toBeGreaterThan(4.9);
  });
  it('opens with falling snow in every exposed quarter of a tall view', () => {
    const camera = { x: -500, y: -1400, width: 300, height: 800, step: 1 };
    const settings = startingPrecipitation(1042209067, 0, new Date('2026-12-01T11:00Z'))!;
    const drops = new RainParticles(settings, bufferedWeatherView(camera), roof, 1042209067, camera);
    drops.warm(-.2554);
    const quarters = [0, 0, 0, 0];
    for (let i = 0; i < drops.count; i++) {
      const row = Math.floor((drops.y[i] - camera.y) / 200);
      if (drops.x[i] >= -500 && drops.x[i] < -200 && row >= 0 && row < 4) quarters[row]++;
    }
    expect(quarters.every(n => n > 0)).toBe(true);
    expect(coversWeatherView(bufferedWeatherView(camera), { ...camera, x: -475, y: -1390 })).toBe(true);
    expect(coversWeatherView(bufferedWeatherView(camera), { ...camera, x: 1500 })).toBe(false);
  });
});

describe('worker camera lifecycle', () => {
  it('keeps the visible buffer moving until the next camera has a roof and a painted frame', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    vi.useFakeTimers();
    const makeCanvas = () => {
      const draw = vi.fn(), noop = () => {};
      const ctx = { clearRect: draw, beginPath: noop, moveTo: noop, lineTo: noop, closePath: noop, fill: noop, setTransform: noop };
      return { draw, canvas: { getContext: () => ctx } as unknown as OffscreenCanvas };
    };
    const a = makeCanvas(), b = makeCanvas();
    let finishRoof!: () => void;
    const raster = vi.fn((r: MatteRect) => Promise.resolve(new Uint8Array(r.width * r.height).fill(255)));
    const replies: { id: number; slot?: number; metrics?: { frames: number } }[] = [];
    const run = weatherRuntime({ type: 'weather-init', canvas: a.canvas, backCanvas: b.canvas,
      settings: startingPrecipitation(63, 0, date)!, terrain: map, seed: 63, metrics: true },
      Promise.resolve({ raster } as any), r => replies.push(r));
    try {
      await run.setView({ type: 'weather-view', view, id: 1, still: false, gameFrame: 300 });
      run.setForeground({ type: 'weather-foreground', id: 1 });
      const visible = [a, b][replies.at(-1)!.slot!];
      raster.mockImplementationOnce(r => new Promise(resolve => {
        finishRoof = () => resolve(new Uint8Array(r.width * r.height).fill(255));
      }));
      const prepare = run.setView({ type: 'weather-view', view: { ...view, x: 96 }, id: 2, still: false, gameFrame: 300 });
      await Promise.resolve();
      vi.advanceTimersByTime(200);
      expect(visible.draw.mock.calls.length).toBeGreaterThan(4);
      expect(replies.every(r => r.id === 1)).toBe(true);
      finishRoof(); await prepare;
      run.setForeground({ type: 'weather-foreground', id: 2 });
      expect(replies.at(-1)?.id).toBe(2);
      expect(replies.at(-1)?.slot).not.toBe(replies[0].slot);
      expect(replies.at(-1)?.metrics?.frames).toBeGreaterThan(4);
    } finally { run.stop(3); vi.useRealTimers(); }
  });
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
  it('continues after one slow frame and keeps a still sample after sustained over-budget drawing', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    vi.useFakeTimers();
    let ms = 100;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ms);
    const noop = () => {};
    const ctx = { clearRect: () => { ms += 12; }, beginPath: noop, moveTo: noop, lineTo: noop,
      closePath: noop, fill: noop, setTransform: noop };
    const replies: { weather: string }[] = [];
    try {
      const runtime = weatherRuntime({ type: 'weather-init', canvas: { getContext: () => ctx } as unknown as OffscreenCanvas,
        settings: startingPrecipitation(63, 0, date)!, terrain: map, seed: 63, metrics: false },
        Promise.resolve({ raster: async () => sky } as any), r => replies.push(r));
      await runtime.setView({ type: 'weather-view', view, id: 10, still: false, gameFrame: 300 });
      runtime.setForeground({ type: 'weather-foreground', id: 10 });
      for (let i = 0; i < 4; i++) { ms += 66; vi.advanceTimersToNextTimer(); }
      expect(replies.map(r => r.weather)).toEqual(['foreground', 'playing', 'still']);
      runtime.stop(11);
    } finally { clock.mockRestore(); vi.useRealTimers(); }
  });
});
