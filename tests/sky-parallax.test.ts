import { expect, it } from 'vitest';
import { createSkyPainter, spriteFiles, type SkySprite } from '../src/sky/parallax';
import { startingSky } from '../src/sky/start-state';

const state = { ...startingSky(786433191, 0, new Date('2026-12-01T12:00:00Z')),
  clouds: 0, fog: 0, noGradient: true };
const opaque = new Uint8Array([255]);
const snowyCamera = { x: -12400, y: -300 };
const pixel = (x: number, y: number) => ({ x, y, width: 1, height: 1, step: 1 });

function fixture(id: number, sprite: SkySprite, tint = [255, 255, 255]) {
  const palette = new Uint8Array(11 * 512 * 3);
  for (let x = 0; x < 512; x++) palette.set(tint, (id * 512 + x) * 3);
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
    for (let x = 0; x < 512; x++) art.palette.set([0, 255, 0], (front * 512 + x) * 3);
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

it('moves the near mountain one game pixel on screen per 25 pixels of camera travel', () => {
  const alpha = new Uint8Array(1024 * 512);
  for (let y = 0; y < 512; y++) alpha[y * 1024 + 600] = 255;
  const paint = createSkyPainter(fixture(5, { width: 1024, height: 512, alpha }), state);
  const row = { x: -12600, y: -300, width: 400, height: 1, step: 1 };
  const mask = new Uint8Array(row.width).fill(255);
  const bright = (rgba: Uint8ClampedArray) => Array.from(rgba.filter((_, i) => i % 4 === 0))
    .flatMap((v, x) => v ? [x] : []);
  const x = bright(paint(row, mask, snowyCamera));
  expect(x).toHaveLength(1);
  const shifted = { ...snowyCamera, x: snowyCamera.x - 25 };
  expect(bright(paint({ ...row, x: row.x - 25 }, mask, shifted))).toEqual([x[0] + 1]);
});

it('samples the sunset in screen pixels and applies the independent sunset opacity', () => {
  const alpha = new Uint8Array(256);
  alpha[7] = 204;
  const paint = createSkyPainter(fixture(2, { width: 1, height: 256, alpha }), state);
  const y = snowyCamera.y - 121 + 7;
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
  expect([...createSkyPainter(art, { ...state, noGradient: false })(rect, opaque, snowyCamera, { gradientAlpha: 1 })])
    .toEqual([0, 0, 0, 255]);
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
  expect([...paint(rect, mask, { x: 213.5, y: 121 }, { gradientAlpha: 1 })]).toEqual([
    0, 0, 0, 0, 30, 80, 140, 70, 200, 40, 30, 255,
    10, 120, 50, 255, 0, 0, 0, 0, 10, 120, 50, 150,
  ]);
});

it('keeps one mountain texel per map pixel on both sides of the world', () => {
  const width = 64, height = 512;
  const alpha = Uint8Array.from({ length: width * height }, (_, i) => i % width);
  const paint = createSkyPainter(fixture(6, { width, height, alpha }), state);
  for (const x of [-12544, 227, 15117]) {
    const rect = { x, y: -85, width, height: 1, step: 1 };
    const row = paint(rect, new Uint8Array(width).fill(255));
    expect(new Set(row.filter((_, i) => i % 4 === 0)).size).toBe(width);
  }
});

it('projects the native sunset once over the full world without repeating it or clamping at the opening', () => {
  const alpha = Uint8Array.from({ length: 256 }, (_, y) => y);
  const paint = createSkyPainter(fixture(2, { width: 1, height: 256, alpha }), state);
  const rect = { x: 227, y: -31744, width: 1, height: 1990, step: 16 };
  const samples = paint(rect, new Uint8Array(rect.height).fill(255)).filter((_, i) => i % 4 === 0);
  expect(new Set(samples).size).toBe(242);
  expect(samples.every((v, i) => i === 0 || (v >= samples[i - 1] && v <= samples[i - 1] + 1))).toBe(true);
  expect(samples[1500]).toBeGreaterThan(samples[1000]);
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
