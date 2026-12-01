import { readFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { painterFromArchive } from '../src/sky/art';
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
    for (const camera of [undefined, { x, y: rect.y }]) {
      const value = [...paint(rect, Uint8Array.of(255), camera)];
      expect(value).toEqual(expected);
      const observed = expected === hills ? [156.4, 145.3, 163.2] : [144.8, 138.6, 174.7];
      for (let i = 0; i < 3; i++) expect(Math.abs(value[i] - observed[i])).toBeLessThan(1);
    }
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

it('uses the warm desert grade and the weather script’s snow/slush Hills override', async () => {
  const rect = { x: 3635, y: -301, width: 1, height: 1, step: 1 };
  const mask = Uint8Array.of(255);
  const clear = await surface('clear');
  expect([...clear({ ...rect, x: 7280 }, mask)]).toEqual([156, 138, 150, 255]);
  for (const type of ['snow', 'slush'] as const) {
    const snowy = await surface(type);
    expect([...snowy(rect, mask)]).toEqual(winter);
    expect([...snowy({ ...rect, x: 7280 }, mask)]).toEqual([156, 138, 150, 255]);
  }
});

it('blends atlas boundaries continuously, repeats across worlds, and preserves the matte', () => {
  // Four 512-wide columns: neutral, freezing, hot, neutral.
  const grade = createSkyGrading({ ...grading, width: 4, height: 2, offsetY: 1 },
    Uint8Array.of(0, 1, 2, 0, 0, 1, 2, 0), false, 300);
  function strip(x: number, width: number, y = -256, alpha = 255, observer?: number) {
    const rgba = new Uint8ClampedArray(width * 4);
    for (let i = 0; i < width; i++) rgba.set([156, 145, 163, alpha], i * 4);
    grade({ x, y, width, height: 1, step: 1 }, rgba,
      observer === undefined ? undefined : { x: observer, y });
    return rgba;
  }
  const whole = strip(-768, 1536);
  expect(whole).toEqual(Uint8ClampedArray.from([...strip(-768, 768), ...strip(0, 768)]));
  expect(whole).toEqual(strip(-768 - 2048, 1536));
  for (let i = 4; i < whole.length; i++)
    expect(Math.abs(whole[i] - whole[i - 4])).toBeLessThanOrEqual(1);
  expect([...strip(-1, 1, -256, 0)]).toEqual([156, 145, 163, 0]);
  expect(strip(0, 1, -256, 64)[3]).toBe(64);
  // A real camera applies its own biome to the whole frame, including the
  // neighboring cell visible over the border. A fixed map crosses gradually.
  expect([...strip(1, 1, -256, 255, -1)]).toEqual(winter);
  expect([...strip(1, 1)]).not.toEqual(winter);
  expect([...strip(-256, 1, -633)]).toEqual(hills);
  expect([...strip(-256, 1, -512)]).not.toEqual(hills);
  expect([...strip(-256, 1, -391)]).toEqual(winter);
  expect([...strip(-256, 1, -30000, 255, -256)]).toEqual(winter);
});
