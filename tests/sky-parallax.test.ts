import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { loadSkyPainter, painterFromArchive } from '../src/sky/art';
import { createSkyPainter, spriteFiles, type SkySprite } from '../src/sky/parallax';
import { ridgeCloudColumns, sceneryCamera, sceneryColumns, surfaceColumns, surfaceViews } from '../src/sky/mountain-panorama';
import { startingSky } from '../src/sky/start-state';

const state = { ...startingSky(786433191, 0, new Date('2026-12-01T12:00:00Z')),
  clouds: 0, fog: 0, noGradient: true };
const opaque = new Uint8Array([255]);
const snowyCamera = { x: -12400, y: -300 };
const pixel = (x: number, y: number) => ({ x, y, width: 1, height: 1, step: 1 });

it('shares fixed artwork without leaking cloud drift, sightlines or weather between maps', async () => {
  const archive = Uint8Array.from(readFileSync(new URL('../src/sky/sky-art.bin', import.meta.url))).buffer;
  const reused = await loadSkyPainter(archive, 'regular');
  const mask = new Uint8Array(1680 * 24).fill(255);
  const rect = { x: -53760, y: -960, width: 1680, height: 24, step: 64 };
  const snapshot = { ...state, cloudDrift: -38.12345, clouds: .8 };
  const original = reused(snapshot);
  const a = original(rect, mask);
  for (const cloudDrift of [50.6, -255.03, 0]) {
    const next = { ...state, cloudDrift, clouds: .5 };
    const shifted = { ...rect, x: rect.x + 107520 };
    const paint = reused(next), separate = await painterFromArchive(archive, next);
    for (const view of [shifted, rect])
      expect(Buffer.from(paint(view, mask)).equals(Buffer.from(separate(view, mask)))).toBe(true);
  }
  expect(Buffer.from(original(rect, mask)).equals(Buffer.from(a))).toBe(true);
  expect(Buffer.from(reused(snapshot)(rect, mask)).equals(Buffer.from(a))).toBe(true);
});

function fixture(id: number, sprite: SkySprite, tint = [255, 255, 255]) {
  const palette = new Uint8Array(11 * 512 * 3);
  for (let x = 0; x < 512; x++) palette.set(tint, ((id - 1) * 512 + x) * 3);
  return { palette, sprites: new Map([[id, sprite]]) };
}

it('composites each overlapping pair of mountain and cloud sheets in Noita draw order', () => {
  // File slots from 0x888c80; the separate native draw list is traversed
  // forwards by 0x889cb0. Test names so swapping either slots or draws fails.
  const nativeOrder = ['parallax_clounds_01', 'storm_clouds_03', 'parallax_mountains_02',
    'parallax_clounds_02', 'storm_clouds_02', 'parallax_mountains_layer_02',
    'parallax_mountains_layer_01', 'storm_clouds_01'];
  const ids: ReadonlyMap<string, number> = new Map(spriteFiles.map(([id, name]) => [name, id]));
  const sprite = { width: 1, height: 512, alpha: new Uint8Array(512).fill(255) };
  const camera = { x: 227, y: -85 }, rect = pixel(227, -201);
  for (let i = 1; i < nativeOrder.length; i++) {
    const back = ids.get(nativeOrder[i - 1])!, front = ids.get(nativeOrder[i])!;
    const art = fixture(back, sprite, [255, 0, 0]);
    for (let x = 0; x < 512; x++) art.palette.set([0, 255, 0], ((front - 1) * 512 + x) * 3);
    art.sprites.set(front, sprite);
    const paint = createSkyPainter(art, state);
    const caseName = `${nativeOrder[i]} over ${nativeOrder[i - 1]}`;
    const frontIsStorm = nativeOrder[i].startsWith('storm_');
    // With full cloud cover a storm's vertex alpha is 153/255. Clear
    // weather removes the storm sheet; ordinary clouds and mountains still draw.
    expect([...paint(rect, opaque, camera, { clouds: 1 })], caseName)
      .toEqual(frontIsStorm ? [102, 153, 0, 255] : [0, 255, 0, 255]);
    expect([...paint(rect, opaque, camera, { clouds: 0 })], caseName)
      .toEqual(frontIsStorm ? [255, 0, 0, 255] : [0, 255, 0, 255]);
  }
});

it('moves and repeats the near mountain at its native internal-resolution rate', () => {
  const alpha = new Uint8Array(1024 * 512);
  for (let y = 0; y < 512; y++) alpha[y * 1024 + 660] = 255;
  const paint = createSkyPainter(fixture(5, { width: 1024, height: 512, alpha }), state);
  const mask = new Uint8Array(425).fill(255);
  function markedColumn(x: number, resolution?: { width: number; height: number }) {
    const row = { x: x - 214, y: -159, width: mask.length, height: 1, step: 1 };
    const rgb = paint(row, mask, { x, y: -141, resolution });
    return Array.from(rgb.filter((_, i) => i % 4 === 0)).flatMap((v, col) => v ? [col] : []);
  }
  expect(markedColumn(-4905)).toEqual([249]);
  expect(markedColumn(-4905 + 25)).toEqual([246]);
  // 1024 texels × depth 25 / (1280 internal / 427 virtual pixels).
  expect(markedColumn(-4905 + 8540)).toEqual([249]);
  expect(markedColumn(-4905 - 8540)).toEqual([249]);
  const half = { width: 640, height: 360 };
  expect(markedColumn(7000, half)).toEqual([253]);
  expect(markedColumn(7000 + 17080, half)).toEqual([253]);
});

it('places the etched church at its measured position above the High Alchemist', async () => {
  const packed = gunzipSync(readFileSync(new URL('../src/sky/sky-art.bin', import.meta.url)));
  // Isolate the shipped detail artwork in white. In the stock 1280x720 F2
  // frame for seed 4208 at (-4905,-301), the steeple starts at (749,364).
  // At texel centers red minus blue separates its 48 pixels (>= -27) from
  // all 237 background pixels (<= -29). Its sprite tip is (660,161).
  const palette = 4 + packed.readUInt32LE(0), stride = 512 * 3;
  packed.fill(0, palette, palette + 11 * stride);
  packed.fill(255, palette + 4 * stride, palette + 5 * stride);
  const paint = await painterFromArchive(Uint8Array.from(gzipSync(packed)).buffer, state);
  const rect = { x: -4880, y: -161, width: 15, height: 19, step: 1 };
  const mask = new Uint8Array(15 * 19).fill(255);
  const rgba = paint(rect, mask, { x: -4905, y: -141 });
  // The native winter camera and the fixed panorama can have different tints.
  const silhouette = (pixels: Uint8ClampedArray) => pixels.filter((_, i) => i % 4 === 0).map(a => Number(a > 64));
  const outline = silhouette(rgba);
  expect(silhouette(paint(rect, mask))).toEqual(outline);
  expect(silhouette(paint({ ...rect, x: rect.x + 1024 }, mask))).not.toEqual(outline);
  const unobstructed = paint({ ...rect, y: -302 }, mask, { x: -4905, y: -301 });
  expect(silhouette(unobstructed)).toEqual(outline);
  expect(outline.reduce((a, b) => a + b, 0)).toBe(48);
  expect(createHash('sha256').update(outline).digest('hex')).toBe('7f7c98206805ab67489c6edb12e09372291630e68949b01088160878a90208b6');
});

it('samples the sunset in screen pixels and applies the independent sunset opacity', () => {
  const alpha = new Uint8Array(256);
  alpha[7] = 204;
  const paint = createSkyPainter(fixture(2, { width: 1, height: 256, alpha }), state);
  const y = snowyCamera.y - 120 + 7;
  expect(paint(pixel(snowyCamera.x, y), opaque, snowyCamera)[0]).toBe(204);
  expect(paint(pixel(snowyCamera.x, y), opaque, snowyCamera, { sunsetAlpha: 0.5 })[0]).toBe(102);
  expect(paint(pixel(snowyCamera.x, y + 1), opaque, snowyCamera)[0]).toBe(0);
  expect(paint(pixel(snowyCamera.x, y + 256), opaque, snowyCamera)[3]).toBe(0);
});

it('tints the RGB gradient artwork separately from the shader path', () => {
  const art = fixture(1, { width: 1, height: 1, alpha: opaque, rgba: Uint8Array.of(200, 60, 10, 255) },
    [128, 255, 255]);
  const rect = pixel(snowyCamera.x, snowyCamera.y);
  expect([...createSkyPainter(art, state)(rect, opaque, snowyCamera, { gradientAlpha: 1 })])
    .toEqual([100, 60, 10, 255]);
  const shader = createSkyPainter(art, { ...state, noGradient: false });
  const base = createSkyPainter({ ...art, sprites: new Map() }, { ...state, noGradient: false });
  expect(shader(rect, opaque, snowyCamera, { gradientAlpha: 1 })).toEqual(base(rect, opaque, snowyCamera));
  expect([...base(rect, opaque, snowyCamera)][0]).toBeGreaterThan(128);
});

it('keeps colored gradient texels and cutouts when reusing flat sky rows', () => {
  const sprite: SkySprite = {
    width: 2, height: 2, alpha: Uint8Array.of(255, 255, 255, 255),
    rgba: Uint8Array.of(200, 40, 30, 255, 30, 80, 140, 255,
      10, 120, 50, 255, 10, 120, 50, 255),
  };
  const paint = createSkyPainter(fixture(1, sprite), state);
  const rect = { x: 0, y: 0, width: 3, height: 2, step: 1 };
  const mask = Uint8Array.of(0, 70, 255, 255, 0, 150);
  expect([...paint(rect, mask, { x: 214.5, y: 120 }, { gradientAlpha: 1 })]).toEqual([
    0, 0, 0, 0, 30, 80, 140, 70, 200, 40, 30, 255,
    10, 120, 50, 255, 0, 0, 0, 0, 10, 120, 50, 150,
  ]);
});

it.each([[3, 1066], [4, 1140], [5, 1024], [6, 1024], [7, 800], [8, 256], [9, 256], [10, 256]])(
  'freezes sheet %i at its original scale at the snowy ridge, Alchemist and desert in each world',
  (id, width) => {
    const height = 512;
    const alpha = Uint8Array.from({ length: width * height }, (_, i) => (i % width + 7 * Math.floor(i / width)) % 251);
    const art = fixture(id, { width, height, alpha });
    const paint = createSkyPainter(art, { ...state, clouds: 1 });
    const mask = new Uint8Array(427).fill(255);
    for (const { x, y } of surfaceViews) for (const world of [-1, 0, 1]) {
      const camera = { x: x + world * 35840, y };
      for (const dy of [-100, -20, 50]) {
        const strip = { x: camera.x - 214.5, y: y + dy, width: 427, height: 1, step: 1 };
        const frame = paint(strip, mask, camera);
        expect(Buffer.from(paint(strip, mask)).equals(Buffer.from(frame))).toBe(true);
      }
    }
  });

it('renders one copy of each foreground summit per 8,540 world pixels, including at tile boundaries', () => {
  const width = 1024, height = 512;
  const alpha = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    alpha.fill(255, y * width + 646, y * width + 649);
    alpha[y * width + 220] = 153;
  }
  const paint = createSkyPainter(fixture(6, { width, height, alpha }), state);
  const strip = { x: -13480, y: -160, width: 8540, height: 1, step: 1 };
  const mask = new Uint8Array(strip.width).fill(255);
  const reds = paint(strip, mask).filter((_, i) => i % 4 === 0);
  expect(reds.filter(r => r === 255).length).toBe(3);
  expect(reds.filter(r => r === 153).length).toBe(1);
  const split = 512;
  const left = paint({ ...strip, width: split }, mask.subarray(0, split));
  const right = paint({ ...strip, x: strip.x + split, width: strip.width - split }, mask.subarray(split));
  expect([...left, ...right].filter((_, i) => i % 4 === 0)).toEqual([...reds]);
  const firstSummit = strip.x + reds.indexOf(255) + 0.5;
  const overviewRect = { ...strip, x: firstSummit - 202, width: 128, step: 4 };
  const overview = paint(overviewRect, mask.subarray(0, 128)).filter((_, i) => i % 4 === 0);
  const detail = paint({ ...overviewRect, x: overviewRect.x + 1.5, y: strip.y + 1.5, width: 512, step: 1 },
    mask.subarray(0, 512)).filter((_, i) => i % 4 === 0);
  expect(overview.includes(255)).toBe(true);
  expect([...overview]).toEqual([...detail].filter((_, i) => i % 4 === 0));
});

it('advances mountain artwork one source column per world pixel between the lake and desert', () => {
  const width = 800, height = 40;
  const alpha = new Uint8Array(width * height);
  for (let x = 0; x < width; x++)
    for (let y = Math.min(height - 1, Math.floor(Math.abs(x - 400) / 8)); y < height; y++) alpha[y * width + x] = 255;
  const sample = sceneryColumns(7, { width, height, alpha }, 1280 / 427 / 40);
  const from = 2500, count = 12000;
  let previous: number | undefined, longest = 0, run = 0;
  for (const { first, end, view } of surfaceColumns(from, 1, count).spans) {
    const column = sample(view);
    for (let x = first; x < end; x++) {
      const tx = ((column(from + x + 0.5) % width) + width) % width;
      run = previous === tx ? run + 1 : 1;
      longest = Math.max(longest, run);
      previous = tx;
    }
  }
  expect(longest).toBeLessThanOrEqual(2); // A registered strip can meet another at the same texel.
});

it('places an isolated translucent cloud once at its seed-shifted longitude between registered views', () => {
  const width = 1140, height = 300, crest = 820, phase = 18;
  const alpha = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    const top = 210 - Math.max(0, 150 - Math.abs(x - crest));
    for (let y = top; y < height; y++) alpha[y * width + x] = 102;
  }
  const rate = 1280 / 427 / 30;
  const sample = sceneryColumns(4, { width, height, alpha }, rate, phase);
  const from = 4800, count = 3100, matches: number[] = [];
  const views = [{ x: 2816, y: -64 }, { x: 15100, y: -65 }];
  for (const { first, end, view } of surfaceColumns(from, 1, count, views).spans) {
    const at = sample(view);
    for (let x = first; x < end; x++) if (at(from + x + 0.5) === crest) matches.push(from + x);
  }
  expect(matches).toHaveLength(1);
  expect(Math.abs(matches[0] - ((crest - 214.5 - phase) / rate + 214.5))).toBeLessThanOrEqual(1);
});

it('keeps the full mountain foot behind translucent clouds between registered views', () => {
  const width = 800, height = 512;
  const alpha = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    const top = 100 + Math.round(70 * Math.cos(x * 2 * Math.PI / width));
    for (let y = top; y < height; y++) alpha[y * width + x] = 255;
  }
  const sample = sceneryColumns(7, { width, height, alpha }, 1280 / 427 / 40);
  for (const offset of [-35840, 0, 35840]) {
    const from = 2816 + offset, count = 15100 - 2816;
    const valid = surfaceColumns(from, 1, count).spans.every(({ first, end, view }) => {
      const column = sample(view);
      for (let x = first; x < end; x++) {
        const u = column(from + x + 0.5);
        if (u < 0 || u >= width || alpha[170 * width + u] !== 255) return false;
      }
      return true;
    });
    expect(valid).toBe(true);
  }
});

function sourceSheet(id: number): SkySprite {
  const data = gunzipSync(readFileSync(new URL('../src/sky/sky-art.bin', import.meta.url)));
  const header = data.readUInt32LE(0);
  const { sprites } = JSON.parse(data.subarray(4, 4 + header).toString()) as {
    sprites: { id: number; width: number; height: number; hasColor: boolean }[];
  };
  let offset = 4 + header + 11 * 512 * 3;
  for (const sprite of sprites) {
    const area = sprite.width * sprite.height;
    if (sprite.id === id) return { ...sprite, alpha: data.subarray(offset, offset + area) };
    offset += area * (sprite.hasColor ? 5 : 1);
  }
  throw Error('Missing artwork for sky layer ' + id);
}

it('keeps both original slopes of the near ridge west of spawn without mirroring its summit', () => {
  const ridge = sourceSheet(6), start = -245, width = 220;
  const sample = sceneryColumns(6, ridge, 1280 / 427 / 25);
  const { view } = surfaceColumns(start, 1, width).spans[0];
  const at = sample(view);
  const columns = Array.from({ length: width }, (_, i) => at(start + i + 0.5));
  // Texel 871 is the small summit east of the highest peak in the shipped sheet.
  const tip = columns.indexOf(871);
  expect(columns.filter(x => x === 871)).toHaveLength(1);
  expect(columns.slice(tip - 32, tip + 33)).toEqual(Array.from({ length: 65 }, (_, i) => 871 - 32 + i));
  const top = (u: number) => {
    for (let y = 0; y < ridge.height; y++) if (ridge.alpha[y * ridge.width + u] > 127) return y;
    return ridge.height;
  };
  for (let i = 1; i < width; i++) {
    if (columns[i] !== (columns[i - 1] + 1) % ridge.width)
      expect(Math.abs(top(columns[i]) - top(columns[i - 1]))).toBeLessThanOrEqual(1);
  }
});

it('preserves the far ridge measured in the desert ruins gameplay capture', () => {
  const rate = 1280 / 427 / 40, ridge = sourceSheet(7);
  const getColumn = sceneryColumns(7, ridge, rate);
  const from = 5200, width = 1800, marked: number[] = [];
  for (const { first, end, view } of surfaceColumns(from, 1, width).spans) {
    const at = getColumn(view);
    for (let i = first; i < end; i++) if (at(from + i + 0.5) === 644) marked.push(from + i);
  }
  expect(marked).toEqual([6171]);
  // Stock 1280 × 720 F2 screenshot, seed 1762272578, camera (6189,-26).
  // Left and right edges of the solid mountain at three screen heights,
  // measured at gameplay texel centres, away from foreground terrain and UI.
  const paint = createSkyPainter(fixture(7, ridge), state);
  const mask = new Uint8Array(427).fill(255);
  for (const [sy, left, right] of [[15, 164, 221], [25, 153, 227], [35, 145, 233]]) {
    const row = paint({ x: 5975, y: -146 + sy, width: 427, height: 1, step: 1 }, mask);
    const edge = Array.from({ length: 160 }, (_, i) => 90 + i).filter(x => row[x * 4] === 255);
    expect([edge[0], edge.at(-1)]).toEqual([left, right]);
  }
});

it('joins the shipped cloud banks within their native column-to-column alpha change', () => {
  const scale = 1280 / 427;
  const camera = sceneryCamera(7, sourceSheet(7), scale / 40);
  const { cloudDrift } = startingSky(1762272578, 0, new Date('2026-12-02T20:00:00Z'));
  for (const [id, depth] of [[3, 50], [4, 30]]) {
    const { width, height, alpha } = sourceSheet(id);
    const sample = ridgeCloudColumns({ width, height, alpha }, scale / depth, cloudDrift * 50 / depth, camera);
    const difference = (a: number, b: number) => {
      let sum = 0;
      for (let y = 0; y < height; y++) sum += Math.abs(alpha[y * width + a] - alpha[y * width + b]);
      return sum;
    };
    const nativeMax = Math.max(...Array.from({ length: width }, (_, x) => difference(x, (x + 1) % width)));
    const start = -53760, count = 107520;
    let last: number | undefined, maxJoin = 0;
    for (const { first, end, view } of surfaceColumns(start, 1, count).spans) {
      const column = sample(view);
      for (let i = first; i < end; i++) {
        const u = column(start + i + 0.5);
        if (last !== undefined) {
          const step = Math.abs(u - last);
          if (Math.min(step, width - step) > 2) maxJoin = Math.max(maxJoin, difference(u, last));
        }
        last = u;
      }
    }
    expect(maxJoin).toBeLessThanOrEqual(nativeMax);
  }
});

it('samples the ordinary cloud in front of the far ridge from the same frozen camera between landmarks', () => {
  const ridge = { width: 800, height: 512, alpha: new Uint8Array(800 * 512) };
  for (let x = 0; x < ridge.width; x++) {
    const top = 90 + Math.round(65 * Math.cos(x * 2 * Math.PI / ridge.width));
    for (let y = top; y < ridge.height; y++) ridge.alpha[y * ridge.width + x] = 255;
  }
  const width = 211;
  const cloud = { width, height: 512, alpha: Uint8Array.from({ length: width * 512 }, (_, i) => i % width) };
  const art = fixture(4, cloud);
  art.sprites.set(7, ridge);
  const drift = 17, paint = createSkyPainter(art, { ...state, cloudDrift: drift });
  const scale = 1280 / 427, observation = sceneryCamera(7, ridge, scale / 40);
  for (const wx of [-8000, 4200, 8300, 19000, 44400]) {
    const { view } = surfaceColumns(wx, 1, 1).spans[0];
    const origin = observation(view)(wx + 0.5);
    const texel = Math.floor(wx + 0.5 + origin * (scale / 30 - 1) + drift * 50 / 30);
    expect(paint(pixel(wx, -20), opaque)[0]).toBe((texel % width + width) % width);
  }
});

it('keeps the high sky graded and places the sunset band at each fixed horizon', () => {
  const alpha = Uint8Array.from({ length: 256 }, (_, y) => y);
  const paint = createSkyPainter(fixture(2, { width: 1, height: 256, alpha }), state);
  const rect = { x: 227, y: -31744, width: 1, height: 1800, step: 16 };
  const samples = paint(rect, new Uint8Array(rect.height).fill(255)).filter((_, i) => i % 4 === 0);
  expect(new Set(samples).size).toBeGreaterThan(50);
  expect(samples.every((v, i) => i === 0 || Math.abs(v - samples[i - 1]) <= 1)).toBe(true);
  for (const camera of surfaceViews) for (const dy of [-100, -20, 60]) {
    const r = pixel(camera.x, camera.y + dy);
    expect(paint(r, opaque)).toEqual(paint(r, opaque, camera));
  }
});

it('joins the native storm ceiling continuously and leaves the high sky free from stretched silhouettes', () => {
  const w = 64, h = 112;
  const alpha = Uint8Array.from({length:w*h}, (_, i) => {
    const y = Math.floor(i/w);
    return y > 0 && y < h - 1 - (i % w % 8) ? 255 : 0;
  });
  const paint = createSkyPainter(fixture(8, {width:w, height:h, alpha}), {...state, clouds:1});
  const column = paint({ x:227, y:-6000, width:1, height:5600, step:1 },new Uint8Array(5600).fill(255));
  const sample = (i: number) => column[i*4];
  expect(sample(0)).toBeLessThan(sample(5500));
  for (let i=1;i<5600;i++) if (Math.abs(sample(i) - sample(i-1))>1) throw Error('Discontinuous storm cap');
  const high = paint({x:0,y:-2000,width:w,height:1,step:1}, new Uint8Array(w).fill(255));
  expect(new Set(new Uint32Array(high.buffer)).size).toBe(1);
});

it('preserves the foot of mountain sheets where the lakeshore falls below the opening viewport', () => {
  const sprite = { width: 1, height: 512, alpha: new Uint8Array(512).fill(255) };
  const paint = createSkyPainter(fixture(5, sprite), state);
  for (const y of [150, 220, 350]) expect(paint(pixel(-12940, y), opaque)[0]).toBe(255);
});

it('keeps fractional sky coverage and hidden pixels when copying uniform color across a row', () => {
  const palette = new Uint8Array(11 * 512 * 3);
  for (let i = 0; i < 512; i++) palette.set([81, 167, 243], i * 3);
  const paint = createSkyPainter({ palette, sprites: new Map() }, { ...state, fog: 0.17, noGradient: false });
  const bounds = { x: -1024, y: -15744, width: 33, height: 5, step: 16 };
  const mask = Uint8Array.from({ length: bounds.width * bounds.height }, (_, i) =>
    i < bounds.width ? 0 : [0, 0, 1, 127, 0, 128, 254, 255][i % 8]);
  const output = paint(bounds, mask);
  for (let y = 0; y < bounds.height; y++) {
    for (let x = 0; x < bounds.width; x++) {
      const i = y * bounds.width + x;
      const sample = { ...bounds, x: bounds.x + x * bounds.step, y: bounds.y + y * bounds.step,
        width: 1, height: 1 };
      expect(output.subarray(i * 4, i * 4 + 4)).toEqual(paint(sample, mask.subarray(i, i + 1)));
    }
  }
});
