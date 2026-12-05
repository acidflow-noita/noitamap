import { describe, expect, it, vi } from 'vitest';
import { precipitationWind, startingPrecipitation } from '../src/sky/start-state';
import { addForegroundRoof, particleLimit, rainRoof, RainParticles, weatherMaskRect } from '../src/sky/weather-particles';
import { bufferedWeatherView, coversWeatherView, weatherView } from '../src/sky/weather-layer';
import { weatherForeground } from '../src/sky/weather-foreground';
import { WeatherDeposits } from '../src/sky/weather-deposits';
import { WeatherSurface } from '../src/sky/weather-surface';
import { weatherCaptureAir } from '../src/sky/weather-backdrops';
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
  it('keeps the native far corners when drawing short unsnapped slush in one rectangle', () => {
    const settings = startingPrecipitation(33, 0, date)!;
    const local = { x: -10, y: -10, width: 20, height: 20, step: 1 };
    const particles = new RainParticles(settings, local, roof, 33);
    particles.count = 1;
    particles.x[0] = -0.12345; particles.y[0] = -0.67891;
    const ctx = { clearRect() {}, beginPath() {}, fill() {}, rect: vi.fn() };
    particles.draw(ctx as any);
    const left = Math.fround(particles.x[0] - 1), top = Math.fround(particles.y[0] - 1);
    expect(ctx.rect).toHaveBeenCalledExactlyOnceWith(left - local.x, top - local.y,
      Math.fround(left + 1) - left, Math.fround(top + 1) - top);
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

describe('surface weather material', () => {
  const settings = startingPrecipitation(33, 0, date)!; // slush
  const patch = { x: -8, y: -32, width: 16, height: 64, step: 1 };
  const ground = { left: -8, step: 1, heights: new Float32Array(16).fill(0), solid: new Uint8Array(16).fill(1) };

  it('only deposits during live contact, in the first column that a moving drop hits', () => {
    const ledge = { ...ground, heights: Float32Array.from(ground.heights, (_, i) => i === 8 ? -3 : 4) };
    const snow = startingPrecipitation(8, 0, date)!;
    const field = new WeatherDeposits(snow);
    const sim = new RainParticles(snow, patch, ledge, 8, patch, field);
    sim.warm(.25);
    sim.move({ ...patch, x: -7 }, ledge, .25);
    expect(field.hasDeposits).toBe(false);
    sim.count = 1;
    sim.x[0] = -1; sim.y[0] = -4; sim.vx[0] = 180; sim.vy[0] = 180;
    sim.tick(0, false);
    expect(field.impacts).toBe(1);
    expect(sim.count).toBe(0);
    // Contact keeps the grain at the impact. It falls off the seven-pixel
    // ledge over subsequent ticks, leaving the lower shelf empty at first.
    expect(field.collisionRoof!.heights[8]).toBe(-4);
    let airborne = false;
    for (let i = 0; i < 40; i++) {
      field.tick();
      if (field.collisionRoof!.heights.every((y, col) => y === ledge.heights[col])) airborne = true;
    }
    expect(airborne).toBe(true);
    expect(field.collisionRoof!.heights[8]).toBe(-3);
    // After the viscosity gate the game's granular material tries down-left first.
    expect(field.collisionRoof!.heights[7]).toBe(3);
    sim.count = 1;
    sim.x[0] = -1; sim.y[0] = 2; sim.vx[0] = 180; sim.vy[0] = 0;
    sim.tick(0, false);
    expect(field.impacts).toBe(2);
    expect(field.collisionRoof!.heights[8]).toBe(-3); // the side hit did not land on top
  });

  it('fills the hollow, intercepts the next drop on the pile, and preserves its world position when panning', () => {
    const bowl = { ...ground, heights: Float32Array.from(ground.heights, (_, i) => 4 - Math.min(4, Math.abs(i - 8))) };
    const field = new WeatherDeposits(settings);
    field.bind(bowl);
    field.land(5, 0, patch);
    expect(field.collisionRoof!.heights[8]).toBe(4);
    for (let n = 0; n < 24; n++) field.tick();
    expect(field.collisionRoof!.heights[8]).toBe(3);
    const sim = new RainParticles(settings, patch, bowl, 33, patch, field);
    sim.count = 1;
    sim.x[0] = 0; sim.y[0] = 2.8; sim.vy[0] = 18;
    sim.tick(0, false);
    expect(sim.count).toBe(0);
    expect(field.impacts).toBe(2);
    const original = field.collisionRoof!.heights.slice();
    field.bind({ ...bowl, left: 1000 });
    expect(field.collisionRoof!.heights).toEqual(bowl.heights);
    field.bind(bowl);
    expect(field.collisionRoof!.heights).toEqual(original);
    const nextSeed = new WeatherDeposits(settings);
    nextSeed.bind(bowl);
    expect(nextSeed.collisionRoof!.heights).toEqual(bowl.heights);
  });

  it('pools liquid in a basin but keeps only a film on an open flat', () => {
    const field = new WeatherDeposits(startingPrecipitation(93, 0, date)!);
    const view = { x: 0, y: -4, width: 200, height: 16, step: 1 };
    const heights = new Float32Array(200);
    heights.fill(4, 40, 45);
    field.bind({ left: 0, step: 1, heights, solid: new Uint8Array(200).fill(1) });
    for (let n = 0; n < 100; n++) {
      field.land(42, field.collisionRoof!.heights[42] - 1, view);
      field.land(130, field.collisionRoof!.heights[130] - 1, view);
      for (let j = 0; j < 4; j++) field.tick();
    }
    for (let j = 0; j < 2000 && field.moving; j++) field.tick();
    expect(Math.max(...field.collisionRoof!.heights.slice(40, 45))).toBeLessThanOrEqual(0);
    // A hundred cells make a shallow puddle that spreads out. Its depth
    // differs by at most one pixel between adjacent columns on the flat.
    const flat = field.collisionRoof!.heights.slice(100,160);
    expect(flat.filter(y => y < 0).length).toBeGreaterThan(35);
    expect(Math.max(...flat.slice(1).map((y,i) => Math.abs(y-flat[i])))).toBeLessThanOrEqual(1);
    expect(field.moving).toBe(false);
  });

  it('does not stain open air, the bottom of a view or a dry biome boundary', () => {
    const rect = { x: -2, y: -2, width: 4, height: 8, step: 1 };
    const pixels = map.pixels.slice();
    pixels[14 * map.width + map.width / 2] = 0xffcc9944;
    const mask = new Uint8Array(32).fill(255);
    mask[4 * 4] = 0; // only the first column actually contains terrain
    const roof = rainRoof(rect, rect, mask, { ...map, pixels })!;
    expect([...roof.solid!]).toEqual([1, 0, 0, 0]);
    const field = new WeatherDeposits(settings);
    field.bind(roof);
    for (const i of [1, 2, 3]) field.land(i, -1, rect);
    expect(field.hasDeposits).toBe(false);
    const foreground = new Uint8ClampedArray(rect.width * rect.height * 4);
    foreground[(rect.width + 1) * 4 + 3] = 127;
    addForegroundRoof(roof, rect, rect, foreground);
    expect([...roof.solid!]).toEqual([1, 1, 0, 0]);
  });

  it('carries water downhill under its own momentum and settles it at the foot of the slope', () => {
    const heights = Float32Array.of(0,1,2,3,4,5,5,3,2,1,0);
    const roof = { left: 0, step: 1, heights, solid: new Uint8Array(heights.length).fill(1) };
    const box = { x: 0, y: -8, width: heights.length, height: 24, step: 1 };
    const field = new WeatherDeposits(startingPrecipitation(93, 0, date)!);
    field.bind(roof,box);
    field.land(0,-1,box,1);
    field.tick();
    expect(field.collisionRoof!.heights[0]).toBe(heights[0]);
    expect(field.collisionRoof!.heights[1]).toBe(heights[1]-1);
    for (let i = 0; i < 100; i++) field.tick();
    expect(field.moving).toBe(false);
    expect(Math.min(...field.collisionRoof!.heights.slice(5,7))).toBe(4);
    expect(heights.reduce((sum,y,i) => sum+y-field.collisionRoof!.heights[i],0)).toBe(1);
  });

  it('levels a wide, enclosed pool fed by one drip without losing water', () => {
    const width = 179, heights = new Float32Array(width);
    heights[0] = heights[width-1] = -90;
    const box = { x: -99, y: -100, width, height: 120, step: 1 };
    const field = new WeatherDeposits(startingPrecipitation(93,0,date)!);
    field.bind({ left:box.x, step:1, heights, solid:new Uint8Array(width).fill(1) },box);
    for (let t = 0; t < 4700; t++) {
      if (t < 4000) field.land(45,field.collisionRoof!.heights[45]-1,box,0);
      field.tick(); field.tick();
    }
    const waterline = field.collisionRoof!.heights.slice(1,-1);
    expect(field.impacts).toBe(4000);
    expect(waterline.reduce((a,b) => a-b,0)).toBe(4000);
    expect(Math.max(...waterline) - Math.min(...waterline)).toBeLessThanOrEqual(1);
    expect(field.moving).toBe(false);
  });

  it('intercepts both physical drops and their visible streaks at the top of deep water', () => {
    const settings = startingPrecipitation(93,0,date)!;
    const heights=Float32Array.of(-90,12,12,-90), box={x:0,y:-100,width:4,height:120,step:1};
    const roof={left:0,step:1,heights,solid:new Uint8Array(4).fill(1)};
    const field = new WeatherDeposits(settings), drops = new RainParticles(settings,box,roof,93,box,field);
    for(let i=0;i<100;i++) { field.land(1,field.collisionRoof!.heights[1]-1,box);field.tick(); }
    for(let i=0;i<50;i++)field.tick();
    const surface = field.collisionRoof!.heights[1];
    expect(surface).toBe(-38);
    drops.count=1; drops.x[0]=drops.prevX[0]=1.9; drops.y[0]=surface-1.1; drops.prevY[0]=surface-5;
    drops.vy[0]=180;
    vi.spyOn(field,'draw').mockImplementation(()=>{});
    const vertices:number[]=[];
    const point=(_x:number,y:number)=>vertices.push(y+box.y);
    drops.draw({ clearRect(){},beginPath(){},moveTo:point,lineTo:point,closePath(){},fill(){} } as any);
    expect(Math.max(...vertices)).toBeLessThanOrEqual(surface);
    drops.tick(0,false);
    expect(drops.count).toBe(0);
    expect(field.impacts).toBe(101);
  });

  it('reads the open basin floor under a roof across native tile boundaries', () => {
    const box = {x:-192,y:0,width:320,height:256,step:1};
    const cells = (x:number,y:number) => (x >= -128 && y >= 12 && y < 28) || y >= 205;
    const readable = {left:box.x,step:4,heights:Float32Array.from({length:80},(_,i) => i < 16 ? 204 : 12),
      solid:new Uint8Array(80).fill(1),terrainAt:cells};
    const surface=new WeatherSurface(); const plan=surface.plan(readable,box);
    for(const r of plan.rects)surface.store(r,null,undefined,(x,y)=>Number(cells(x,y)));
    const result=surface.refine(readable,plan.positions);
    for (const x of [-127,-65,-64,-1,0,64]) {
      expect(result.terrainAt!(x,204)).toBe(false);
      expect(result.terrainAt!(x,205)).toBe(true);
      expect(result.heights[x-box.x]).toBe(12);
    }
    expect(surface.plan(readable,{...box,width:80,height:64,step:4}).rects).toEqual([]);
  });

  it('forms a stable snowbank while the same volume of water spreads across the flat', () => {
    const heights = new Float32Array(65);
    const roof = { left: 0, step: 1, heights, solid: new Uint8Array(65).fill(1) };
    const box = { x: 0, y: -32, width: 65, height: 64, step: 1 };
    function settle(seed: number) {
      const field = new WeatherDeposits(startingPrecipitation(seed,0,date)!);
      field.bind(roof,box);
      for (let n = 0; n < 15; n++) {
        field.land(32,field.collisionRoof!.heights[32]-1,box);
        for (let j = 0; j < 5; j++) field.tick();
      }
      for (let j=0; j<100; j++) field.tick();
      expect(field.moving).toBe(false);
      return field.collisionRoof!.heights;
    }
    const snow = settle(8), water = settle(93);
    expect(snow.reduce((a,b) => a-b,0)).toBe(15);
    expect(water.reduce((a,b) => a-b,0)).toBe(15);
    expect(Math.min(...snow)).toBeLessThan(Math.min(...water));
    expect(snow.filter(n => n<0).length).toBeLessThan(water.filter(n => n<0).length);
  });

  it('lets weather pass in front of the tutorial stones wherever the game places their biome', () => {
    const width = 70, pixels = new Uint32Array(width*48);
    const terrain = { width, pixels };
    // The tablet is painted in left_entrance_background.png. The material
    // image explicitly places air here, with real ground below it.
    for (const cx of [-70,0,70]) {
      pixels[13*width+width/2] = 0xff208080;
      const r = {x:cx*512+164, y:-172, width:4, height:160, step:1};
      const a = weatherCaptureAir(new Uint8Array(r.width*r.height),r,terrain)!;
      expect(a[4]).toBe(255);
      expect(a.at(-1)).toBe(0);
      const coarse = weatherCaptureAir(null,{...r,width:1,height:1,step:4},terrain)!;
      expect(coarse[0]).toBe(255);
      const roof = rainRoof(r,r,a,terrain)!;
      const fg = new Uint8ClampedArray(4*r.width*r.height);
      fg[3] = 255;
      addForegroundRoof(roof,r,r,fg);
      expect(roof.heights[0]).toBe(r.y);
    }
  });

  it('keeps exact contact pixels on a slope through zoom changes and reuses the native tiles', () => {
    const surface = new WeatherSurface();
    const floor = (x: number) => 10 - Math.floor(x/3);
    const view = { x: 0, y: -64, width: 64, height: 128, step: 1 };
    function read(step: number) {
      const heights = Float32Array.from({length: 64/step}, (_,i) => step*Math.floor(floor(i*step)/step));
      const broad = { left: 0, step, heights, solid: new Uint8Array(heights.length).fill(1) };
      const { positions, rects } = surface.plan(broad,view);
      for (const r of rects) surface.store(r, null, undefined, (x,y) => Number(y >= floor(x)));
      return { roof: surface.refine(broad,positions), count: rects.length };
    }
    const a = read(4), b = read(2), c = read(8);
    for (const result of [a,b,c]) {
      expect([...result.roof.heights]).toEqual(Array.from({length:64},(_,i) => floor(i)));
      expect([...result.roof.solid!].every(Boolean)).toBe(true);
    }
    expect(a.count).toBeGreaterThan(0);
    expect(b.count + c.count).toBe(0);
    const field = new WeatherDeposits(settings);
    field.bind(a.roof); field.land(34,floor(34)-1,view);
    const before = [...field.collisionRoof!.heights];
    field.bind(c.roof);
    expect([...field.collisionRoof!.heights]).toEqual(before);
  });
  it('resolves each pixel at a cliff edge and lets uncovered columns reach the basin', () => {
    const surface = new WeatherSurface();
    const view = { x: 0, y: -32, width: 128, height: 320, step: 1 };
    const heights = Float32Array.from({ length: 32 }, (_, i) => i < 16 ? 20 : 225);
    const broad = { left: 0, step: 4, heights, solid: new Uint8Array(32).fill(1) };
    const { positions, rects } = surface.plan(broad, view);
    for (const r of rects) surface.store(r, null, undefined,
      (x,y) => Number(x < 61 && y === 21 || y >= 227));
    const open = surface.refine(broad, positions);
    expect([...open.heights.slice(59,66)]).toEqual([21,21,227,227,227,227,227]);
    expect(open.solid?.[61]).toBe(1);
    const dry = surface.refine(broad, positions, (_x,y) => y < 128);
    expect(dry.heights[61]).toBe(128);
    expect(dry.solid?.[61]).toBe(0);
  });
  it('keeps snow contacts across a wide zoom and reads missing contacts in bounded batches while idle', () => {
    const view = { x: -1536, y: -128, width: 384, height: 32, step: 8 };
    const broad = { left: view.x, step: 16, heights: new Float32Array(192),
      solid: new Uint8Array(192).fill(1) };
    const surface = new WeatherSurface();
    expect(surface.plan(broad, view).rects).toEqual([]);
    let tiles = 0;
    for (;;) {
      const batch = surface.plan(broad, view, true);
      const count = batch.rects.reduce((n, r) => n + r.width / 64, 0);
      expect(count).toBeLessThanOrEqual(12);
      for (const r of batch.rects) surface.store(r, null, undefined, (_x, y) => Number(y >= 3));
      tiles += count;
      if (!batch.more) break;
      expect(count).toBeGreaterThan(0);
      expect(tiles).toBeLessThan(192);
    }
    expect(tiles).toBeGreaterThan(12);
    const warmed = surface.plan(broad, view);
    expect(warmed.rects).toEqual([]);
    expect([...surface.refine(broad, warmed.positions).heights].every(y => y === 3)).toBe(true);
  });
  it('bounds the amount remembered while exploring', () => {
    const field = new WeatherDeposits(startingPrecipitation(8, 0, date)!);
    const visit = (x: number) => {
      field.bind({ ...ground, left: x });
      field.land(1, -1, { ...patch, x });
    };
    for (let i = 0; i < 96; i++) visit(64 * i);
    field.bind({ ...ground, left: 0 });
    visit(64 * 96);
    expect(field.intersects({ ...patch, x: 0 })).toBe(true);
    expect(field.intersects({ ...patch, x: 64 })).toBe(false);
    expect(field.intersects({ ...patch, x: 64 * 96 })).toBe(true);
  });

  it('draws stains on verified terrain and keeps the grain directly above the contact pixel', () => {
    const put = vi.fn();
    class Raster {
      pixels?: { data: Uint8ClampedArray };
      getContext() { return { createImageData: (w: number,h: number) => this.pixels = { data: new Uint8ClampedArray(4*w*h) }, putImageData: put }; }
    }
    vi.stubGlobal('OffscreenCanvas', Raster);
    try {
      for (const [type, known] of [[settings, true], [settings, false], [startingPrecipitation(8, 0, date)!, true]] as const) {
        const field = new WeatherDeposits(type);
        // 5 is the native material ID for sand_static. Air has no substrate.
        field.bind({ ...ground, materialAt: (_x, y) => known && y >= 0 ? 5 : undefined });
        field.land(9, -1, patch);
        for (let i = 0; i < 80; i++) field.tick();
        const pixels: number[] = [];
        const ctx = { drawImage(image: Raster, dx: number, dy: number) {
          const bytes = image.pixels!.data;
          for (let i = 0; i < bytes.length / 4; i++) {
            if (bytes[4*i+3] && (i%64)+dx+patch.x === 1) pixels.push(Math.floor(i/64)+dy+patch.y);
          }
        } };
        field.draw(ctx as any, patch);
        expect(pixels.sort((a,b) => a-b)).toEqual(known && type.type === 'slush' ? [-1,0] : [-1]);
        const calls = put.mock.calls.length;
        field.draw(ctx as any, patch);
        expect(put).toHaveBeenCalledTimes(calls);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it('continues wetting an already wet captured texel from its displayed color', async () => {
    const { weatherStainColor } = await import('../src/sky/weather-native-stains');
    const dry = 0xffb28e61;
    let captured = dry;
    for (let i = 0; i < 4; i++) captured = weatherStainColor(1, dry, captured);
    const allowed = new Set<number>();
    let next = captured;
    for (let i = 0; i < 60; i++) {
      next = weatherStainColor(1, dry, next);
      allowed.add(next);
    }
    class Raster {
      data?: Uint8ClampedArray;
      getContext() { return { createImageData: (w: number, h: number) => ({data: this.data = new Uint8ClampedArray(w*h*4)}),
        putImageData() {} }; }
    }
    vi.stubGlobal('OffscreenCanvas', Raster);
    try {
      const field = new WeatherDeposits(startingPrecipitation(93, 0, date)!);
      field.bind({ ...ground, materialAt: (_x, y) => y >= 0 ? 5 : undefined,
        stainBaseAt: () => ({original: dry, current: captured}) });
      field.land(9, -1, patch);
      for (let i = 0; i < 61; i++) field.tick();
      let drawn = 0;
      field.draw({ drawImage(image: Raster, dx: number, dy: number) {
        const x = 1 - dx - patch.x, y = -dy - patch.y;
        if (x < 0 || y < 0 || x >= 64 || y >= 64) return;
        const k = (y * 64 + x) * 4, b = image.data!;
        drawn = ((b[k+3]<<24) | (b[k]<<16) | (b[k+1]<<8) | b[k+2]) >>> 0;
      } } as any, patch);
      expect(allowed.has(drawn)).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('worker camera lifecycle', () => {
  it('pauses all work in the overview and resumes the same weather view without rebuilding its roof', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    vi.useFakeTimers();
    const bind = vi.spyOn(WeatherDeposits.prototype, 'bind');
    const noop = () => {};
    const ctx = {clearRect: noop, drawImage: noop, beginPath: noop, moveTo: noop, lineTo: noop, closePath: noop,
      fill: noop, setTransform: noop};
    const raster = vi.fn(async () => sky);
    const frames: string[] = [];
    const rt = weatherRuntime({ type: 'weather-init', canvas: { getContext: () => ctx, transferToImageBitmap: () => ({}) } as unknown as OffscreenCanvas,
      settings: startingPrecipitation(93, 0, date)!, terrain: map, seed: 93, metrics: false },
      Promise.resolve({raster} as any), m => {frames.push(m.weather); if (m.frame) rt.presented(m.frame);});
    try {
      const job = { type: 'weather-view', view, id: 1, still: false, gameFrame: 300, terrainRevision: 1 } as const;
      await rt.setView(job);
      await rt.setForeground({type: 'weather-foreground', id: 1});
      expect(frames.at(-1)).toBe('playing');
      const samples = raster.mock.calls.length;
      const bindings = bind.mock.calls.length;
      rt.stop(2, true);
      expect(vi.getTimerCount()).toBe(0);
      await rt.setView({...job, id: 3, gameFrame: 500});
      expect(frames.at(-1)).toBe('playing');
      expect(raster).toHaveBeenCalledTimes(samples);
      expect(bind).toHaveBeenCalledTimes(bindings);
      rt.stop(4, true);
      await rt.setView({...job, id: 5, terrainRevision: 2});
      expect(raster).toHaveBeenCalledTimes(samples + 1);
      expect(frames.at(-1)).toBe('foreground');
    } finally { rt.stop(6); bind.mockRestore(); vi.useRealTimers(); }
  });

  it('blocks deposition below an off-screen generated roof before requesting native contact tiles', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    const ctx = { drawImage: vi.fn(), getImageData: (_x: number, _y: number, w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let x = 0; x < w; x++) data[4 * x + 3] = 127;
      return { data };
    } };
    vi.stubGlobal('OffscreenCanvas', class { getContext() { return ctx; } });
    const replies: import('../src/sky/weather-runtime').WeatherReply[] = [];
    const rt = weatherRuntime({ type: 'weather-init', canvas: { getContext: () => ctx } as unknown as OffscreenCanvas,
      settings: startingPrecipitation(93, 0, date)!, terrain: map, seed: 93, metrics: true },
      Promise.resolve({ raster: async (r: MatteRect) => new Uint8Array(r.width * r.height).fill(255) } as any), r => replies.push(r));
    const bitmap = { close: vi.fn() } as unknown as ImageBitmap;
    try {
      await rt.setView({ type: 'weather-view', view, id: 1, still: false, gameFrame: 300 });
      expect(replies.at(-1)?.rect?.step).toBeGreaterThan(1);
      await rt.setForeground({ type: 'weather-foreground', id: 1, bitmap });
      expect(replies.at(-1)?.weather).toBe('sheltered');
      expect(bitmap.close).toHaveBeenCalledTimes(1);
    } finally { rt.stop(2); vi.unstubAllGlobals(); }
  });
  it('pairs every painted bitmap with its world rectangle and bounds unpresented frames during a zoom', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    vi.useFakeTimers();
    const makeCanvas = () => {
      const draw = vi.fn(), noop = () => {};
      const ctx = { clearRect: draw, beginPath: noop, moveTo: noop, lineTo: noop, closePath: noop, fill: noop, setTransform: noop };
      return { draw, canvas: { getContext: () => ctx, transferToImageBitmap: () => ({close(){}}) } as unknown as OffscreenCanvas };
    };
    const a = makeCanvas();
    let finishRoof!: () => void;
    const raster = vi.fn((r: MatteRect) => Promise.resolve(new Uint8Array(r.width * r.height).fill(255)));
    const replies: import('../src/sky/weather-runtime').WeatherReply[] = [];
    const run = weatherRuntime({ type: 'weather-init', canvas: a.canvas,
      settings: startingPrecipitation(63, 0, date)!, terrain: map, seed: 63, metrics: true },
      Promise.resolve({ raster } as any), r => replies.push(r));
    try {
      await run.setView({ type: 'weather-view', view, id: 1, still: false, gameFrame: 300 });
      run.setForeground({ type: 'weather-foreground', id: 1 });
      const first = replies.at(-1)!;
      expect(first.rect).toEqual(view);
      expect(first.bitmap).toBeDefined();
      raster.mockImplementationOnce(r => new Promise(resolve => {
        finishRoof = () => resolve(new Uint8Array(r.width * r.height).fill(255));
      }));
      const prepare = run.setView({ type: 'weather-view', view: { ...view, x: 96 }, id: 2, still: false, gameFrame: 300 });
      await Promise.resolve();
      vi.advanceTimersByTime(200);
      expect(a.draw).toHaveBeenCalledTimes(1); // never overwrite the outstanding frame
      expect(replies.every(r => r.id === 1)).toBe(true);
      finishRoof(); await prepare;
      await run.setForeground({ type: 'weather-foreground', id: 2 });
      run.presented(first.frame!);
      expect(replies.at(-1)?.id).toBe(2);
      expect(replies.at(-1)?.frame).toBeGreaterThan(first.frame!);
      expect(replies.at(-1)?.rect).toEqual({...view,x:96});
      expect(replies.at(-1)?.bitmap).not.toBe(first.bitmap);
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
  it('keeps a settled surface when rain ends and paints it again after zooming back in, with no running timer', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    vi.useFakeTimers();
    const noop = () => {};
    const ctx = { clearRect: noop, createImageData: (w: number,h: number) => ({data:new Uint8ClampedArray(w*h*4)}), putImageData: noop, drawImage: vi.fn(), beginPath: noop, moveTo: noop,
      lineTo: noop, closePath: noop, fill: noop, setTransform: noop };
    vi.stubGlobal('OffscreenCanvas', class { getContext() { return ctx; } });
    const settings = { ...startingPrecipitation(93, 0, date)!, duration: 400 };
    const raster = vi.fn(async (r: MatteRect) => {
      const alpha = new Uint8Array(r.width * r.height);
      alpha.fill(255, 0, r.width * Math.ceil(-r.y / r.step));
      return alpha;
    });
    const replies: string[] = [];
    const rt = weatherRuntime({ type: 'weather-init', canvas: { getContext: () => ctx, transferToImageBitmap: () => ({}) } as unknown as OffscreenCanvas,
      settings, terrain: map, seed: 93, metrics: false }, Promise.resolve({ raster } as any), r => { replies.push(r.weather); if(r.frame) rt.presented(r.frame); });
    try {
      const job = { type: 'weather-view', view, id: 1, still: false, gameFrame: 300 } as const;
      await rt.setView(job);
      await rt.setForeground({ type: 'weather-foreground', id: 1 });
      await rt.setForeground({ type: 'weather-foreground', id: 1, contacts: [] });
      vi.advanceTimersByTime(11000);
      expect(replies.at(-1)).toBe('settled');
      expect(vi.getTimerCount()).toBe(0);
      rt.stop(2); ctx.drawImage.mockClear();
      await rt.setView({ ...job, gameFrame: 1000, id: 3 });
      rt.setForeground({ type: 'weather-foreground', id: 3 });
      expect(replies.at(-1)).toBe('settled');
      expect(ctx.drawImage).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally { rt.stop(4); vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
  it('keeps rain moving through sustained 3 ms paints and freezes only after repeated over-budget paints', async () => {
    const { weatherRuntime } = await import('../src/sky/weather-runtime');
    vi.useFakeTimers();
    let ms = 100, paintMs = 3;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => ms);
    const noop = () => {};
    const ctx = { clearRect: () => { ms += paintMs; }, beginPath: noop, moveTo: noop, lineTo: noop,
      closePath: noop, fill: noop, setTransform: noop };
    const replies: { weather: string }[] = [];
    try {
      const runtime = weatherRuntime({ type: 'weather-init', canvas: { getContext: () => ctx, transferToImageBitmap: () => ({}) } as unknown as OffscreenCanvas,
        settings: startingPrecipitation(63, 0, date)!, terrain: map, seed: 63, metrics: false },
        Promise.resolve({ raster: async () => sky } as any), r => { replies.push(r); if(r.frame) runtime.presented(r.frame); });
      await runtime.setView({ type: 'weather-view', view, id: 10, still: false, gameFrame: 300 });
      runtime.setForeground({ type: 'weather-foreground', id: 10 });
      for (let i = 0; i < 12; i++) { ms += 66; vi.advanceTimersToNextTimer(); }
      expect(replies.at(-1)!.weather).toBe('playing');
      paintMs = 12;
      for (let i = 0; i < 5; i++) { ms += 66; vi.advanceTimersToNextTimer(); }
      expect(replies[0].weather).toBe('foreground');
      expect(replies.slice(1,-1).every(r => r.weather === 'playing')).toBe(true);
      expect(replies.at(-1)!.weather).toBe('still');
      runtime.stop(11);
    } finally { clock.mockRestore(); vi.useRealTimers(); }
  });
});
