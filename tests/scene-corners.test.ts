import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { isCompiledScan, markCompiledScan, uniformSceneCorner } from '../src/telescope/scene-corners';

const source = readFileSync('lib/noita-telescope-vm/js/utils.js', 'utf8');
const noise = readFileSync('lib/noita-telescope-vm/js/edge_noise.js', 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export /gm, '');
const original = new Function('BIOME_COLOR_TO_NAME', 'colorIneligible', `
  const getWorldSize = () => 70, getWorldCenter = () => 35;
  const CHUNK_SIZE = 512, WORLD_CHUNK_CENTER_Y = 14;
  const PROBE_X = new Int32Array(8), PROBE_Y = new Int32Array(8);
  ${noise}
  ${source.match(/function bandBiomeMap\([\s\S]*?\n\}/)![0]}
  ${source.match(/function getBiomeAtWorldCoordinates\([\s\S]*?\n\}/)![0]}
  return getBiomeAtWorldCoordinates;
`);

it('matches the pinned scene lookup across pixel phases, seams and vertical world bands', () => {
  const names = { 1: 'alpha', 2: 'beta', 3: 'alpha' };
  const lookup = original(names, (color: number) => color === 2);
  const plane = (shift: number) => Uint32Array.from({ length: 70 * 48 }, (_, i) =>
    0xff000000 + ((Math.floor(i % 70 / 3) + Math.floor(i / 210) + shift) % 4));
  const map = { pixels: plane(0), heavenPixels: plane(1), hellPixels: plane(2) };
  let direct = 0, delegated = 0;
  for (let tx = 0; tx < 512; tx++) for (let ty = 0; ty < 512; ty++) {
    const x = ((tx * 11 + ty * 5) % 210 - 105) * 512 + tx;
    const y = ((tx * 17 + ty * 3) % 144 - 62) * 512 + ty;
    const name = uniformSceneCorner(map, x, y, names);
    if (name === undefined) { delegated++; continue; }
    if (name !== lookup(map, x, y, false, 'normal', true).biome) throw Error('Wrong corner at ' + [x, y]);
    direct++;
  }
  expect(direct).toBeGreaterThan(200000);
  expect(delegated).toBeGreaterThan(1000);
  expect(uniformSceneCorner(map, 12.5, -99, names)).toBeUndefined();
});

it('defers differing diagonals and keeps opt-in private to the matching input', () => {
  const pixels = new Uint32Array(70 * 48).fill(1);
  const map = { pixels, heavenPixels: pixels, hellPixels: pixels };
  const names = { 1: 'room', 2: 'room' };
  expect(isCompiledScan(map)).toBe(false);
  markCompiledScan(map);
  expect(isCompiledScan(map)).toBe(true);
  expect(isCompiledScan({ ...map })).toBe(false);
  expect(uniformSceneCorner(map, -17920, 0, names)).toBe('room');
  pixels[13 * 70 + 69] = 2;
  expect(uniformSceneCorner(map, -17920, 0, names)).toBeUndefined();
  expect(uniformSceneCorner(map, -17920 + 42, 0, names)).toBe('room');
});
