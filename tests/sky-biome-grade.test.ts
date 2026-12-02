import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { painterFromArchive } from '../src/sky/art';
import { surfaceViews } from '../src/sky/mountain-panorama';
import { createSkyGrading, type SkyGradeIndex } from '../src/sky/biome-grade';
import { startingSky, type StartingSky } from '../src/sky/start-state';

const archive = gunzipSync(readFileSync(new URL('../src/sky/sky-art.bin', import.meta.url)));
const indexLength = archive.readUInt32LE(0);
const { grading }: { grading: SkyGradeIndex } = JSON.parse(archive.subarray(4, 4 + indexLength).toString());
const hills = [156, 145, 163, 255];
const winter = [144, 138, 175, 255];

// Keep the shipped map, modifiers, sprites and renderer. Flat palette rows
// isolate the final grade from the seed clock and differences in cloud cover.
async function surface(type: StartingSky['type']) {
  const fixture = Buffer.from(archive);
  for (let i = 0; i < 11 * 512; i++) fixture.set(hills.slice(0, 3), 4 + indexLength + 3 * i);
  const state = { ...startingSky(4208, 0, new Date('2026-12-02T05:13:00Z')), type, noGradient: true, fog: 0 };
  return painterFromArchive(Uint8Array.from(gzipSync(fixture)).buffer, state);
}

it('matches the measured winter/Hills difference at the same mountain feature in seed 4208', async () => {
  // Native 1280×720 gameplay frames 310 and 313: 1,378 corresponding
  // samples averaged (156.4,145.3,163.2) in Hills, (144.8,138.6,174.7)
  // in winter. At five seconds the channels have moved at most 0.075.
  const paint = await surface('rain');
  for (const [x, expected] of [[-4905, winter], [3635, hills], [-4905 - 35840, winter]] as const) {
    const rect = { x, y: -301, width: 1, height: 1, step: 1 };
    const value = [...paint(rect, Uint8Array.of(255), { x, y: rect.y })];
    expect(value).toEqual(expected);
    const observed = expected === hills ? [156.4, 145.3, 163.2] : [144.8, 138.6, 174.7];
    for (let i = 0; i < 3; i++) expect(Math.abs(value[i] - observed[i])).toBeLessThan(1);
  }
});

it('matches the absolute mountain colors in two stock 1280×720 gameplay frames', async () => {
  // The same visible slope left of the church, sampled every third screen
  // pixel at x 570…726, y 330…405. These are mean RGBs of 1,378 F2 pixels.
  const scale = 427 / 1280, width = 53, height = 26;
  const mask = new Uint8Array(width * height).fill(255);
  const bytes = Uint8Array.from(gzipSync(archive)).buffer;
  for (const [x, frame, observed] of [
    [-4905, 310, [144.77, 138.61, 174.71]], [3635, 313, [156.36, 145.34, 163.20]],
  ] as const) {
    const state = startingSky(4208, 0, new Date('2026-12-02T00:00:00Z'), true, frame);
    const paint = await painterFromArchive(bytes, state);
    // The renderer samples output pixel centers. Offset the first 3×3
    // sample by one screen pixel to center it exactly at (570.5,330.5).
    const rect = { x: x - 214.5 + 569 * scale, y: -421 + 329 * scale, width, height, step: 3 * scale };
    const rgba = paint(rect, mask, { x, y: -301 });
    const mean = [0, 0, 0];
    for (let i = 0; i < rgba.length; i += 4) {
      for (let ch = 0; ch < 3; ch++) mean[ch] += rgba[i + ch] / mask.length;
    }
    for (let ch = 0; ch < 3; ch++) expect(Math.abs(mean[ch] - observed[ch])).toBeLessThan(3);
  }
});

it('uses the desert and winter targets for native camera observations', async () => {
  const rect = { x: 3635, y: -301, width: 1, height: 1, step: 1 };
  const mask = Uint8Array.of(255);
  const clear = await surface('clear');
  const desert = { x: 7280, y: rect.y };
  expect([...clear({ ...rect, x: desert.x }, mask, desert)]).toEqual([156, 138, 150, 255]);
  for (const type of ['snow', 'slush'] as const) {
    const snowy = await surface(type);
    expect([...snowy(rect, mask, { x: rect.x, y: rect.y })]).toEqual(winter);
    expect([...snowy({ ...rect, x: desert.x }, mask, desert)]).toEqual([156, 138, 150, 255]);
  }
});

it('keeps the high-altitude tint uniform across temples, parallel worlds and zoom levels', async () => {
  // A flat palette isolates biome-shaped bands from the authored mountain silhouettes.
  for (const [weather, expected] of [['rain', hills], ['snow', winter]] as const) {
    const paint = await surface(weather);
    const mask = new Uint8Array(257).fill(255);
    for (const step of [1, 16, 256]) {
      for (const y of [-16000, -7168, -2048]) {
        for (const x of [-35840, -5120, 0, 7168, 10046]) {
          const strip = paint({ x, y, step, width: mask.length, height: 1 }, mask);
          for (let ch = 0; ch < 4; ch++)
            expect(strip.filter((_, i) => i % 4 === ch).every(v => v === expected[ch])).toBe(true);
        }
      }
    }
  }
});

it('matches each surface camera grade and never cuts the sky at a biome or tile boundary', async () => {
  for (const weather of ['rain', 'snow'] as const) {
    const paint = await surface(weather);
    for (const origin of surfaceViews) for (const dx of [-35840, 0, 35840]) {
      const camera = { x: origin.x + dx, y: origin.y };
      const rect = { ...camera, width: 1, height: 1, step: 1 };
      expect(paint(rect, Uint8Array.of(255))).toEqual(paint(rect, Uint8Array.of(255), camera));
    }
    const mask = Uint8Array.of(255, 255);
    for (let chunk = -105; chunk < 105; chunk++) {
      const pixels = paint({ x: chunk * 512 - 1, y: -256, width: 2, height: 1, step: 1 }, mask);
      for (let c = 0; c < 3; c++) expect(Math.abs(pixels[c] - pixels[4 + c])).toBeLessThanOrEqual(1);
    }
  }
});

it('preserves transparency and uses a single camera grade across the whole frame', () => {
  const apply = createSkyGrading({ ...grading, width: 4, height: 2, offsetY: 1 },
    Uint8Array.of(0, 1, 2, 0, 0, 1, 2, 0), false, 300);
  for (const camera of [{ x: -1, y: -256 }, { x: -2049, y: -30000 }]) {
    const frame = Uint8ClampedArray.of(...hills, ...hills.slice(0, 3), 64, ...hills.slice(0, 3), 0);
    apply(frame, camera);
    expect([...frame]).toEqual([...winter, ...winter.slice(0, 3), 64, ...hills.slice(0, 3), 0]);
  }
});
