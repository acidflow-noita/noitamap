import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { projectSpawns, visitProjection } from '../src/telescope/spawn-projection';
import { interiorSpawnBiome } from '../src/telescope/worker-spawns';
import * as kernel from '../src/telescope/world-kernel';

const loaded = kernel.instantiateWorldKernel(Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer);
afterEach(() => vi.restoreAllMocks());

const names = { 1: 'alpha', 2: 'beta', 3: 'empty' } as Record<number, string>;
const backgrounds = new Set(['pillar']);
const tables = {
  alpha: [{ funcName: 'chest' }, { funcName: 'pillar', active: false }, { funcName: 'skip', active: false }],
  beta: [{ funcName: 'chest', active: false }, { funcName: 'test' }],
  empty: [],
} as Record<string, { funcName: string; active?: boolean }[]>;
const mod = (i: number, n: number) => ((i % n) + n) % n;

it.each([false, true])('projects active tile callbacks in order for both fork thresholds (full=%s)', async full => {
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(await loaded);
  const dir = full ? 'noita-telescope-vm' : 'noita-telescope';
  const code = readFileSync(resolve('lib', dir, 'js/poi_scanner.js'), 'utf8');
  const gate = new Function('getWorldCenter', 'TILE_SIZE', 'CHUNK_SIZE', 'WORLD_CHUNK_CENTER_Y',
    code.match(/function getChunkBasesForTileIndexAxis\([\s\S]*?function passesSpawnChunkGate\([\s\S]*?\n\}/)![0] +
    '\nreturn passesSpawnChunkGate;')((short: boolean) => short ? 32 : 35, 10, 512, 14);
  const input: number[] = [];
  for (let i = -2560; i < 2560; i++)
    input.push(~1, i, 0, i & 3, 0, 17, i, 0, 1, i * 3, 17408 + (i % 7), 1);
  const rows = Int32Array.from(input);
  const packet = { biomes: ['first', 'second'], rows };
  for (const short of [false, true]) {
    const width = short ? 64 : 70;
    const plane = (bias: number) => Uint32Array.from({ length: width * 48 }, (_, i) => 1 + (i + bias) % 3);
    const data = { pixels: plane(0), heavenPixels: plane(1), hellPixels: plane(2) };
    const elevators = [width / 2, width / 2 + 2];
    for (const pw of [-512, -1, 0, 1, 512]) {
      const blocked = pw > 0;
      const shift = pw * (width * 512 - (short ? 8 : 0));
      const packed = projectSpawns(packet, data, pw, short, elevators, full, blocked, names, tables, backgrounds)!;
      expect(packed).toBeDefined();
      for (const vertical of [-1, 0, 1]) {
        const dy = vertical * 24570;
        const actual: unknown[] = [], expected = [];
        visitProjection(packed, vertical, shift, dy, site => actual.push({ ...site }));
        for (let i = 0; i < rows.length; i += 4) {
          const flag = rows[i], x = rows[i + 1] + shift, y = rows[i + 2] + dy, index = rows[i + 3];
          if (!gate(x, y, short) || (blocked && (mod(x, 512) >= 507 || mod(y, 512) >= 507))) continue;
          const col = Math.floor(mod(x + width * 256, width * 512) / 512);
          if (vertical === 1 && y >= 34 * 512 && y < 81 * 512 && elevators.includes(col)) continue;
          const band = y < -7168 ? data.heavenPixels : (full ? y >= 17408 : y > 17408) ? data.hellPixels : data.pixels;
          const row = Math.floor(mod(y + 7168, 24576) / 512);
          const callback = names[band[row * width + col]], item = tables[callback][index];
          if (!item || (item.active === false && !backgrounds.has(item.funcName))) continue;
          expected.push({ sourceBiome: packet.biomes[flag < 0 ? ~flag : flag], x, y, spawnFunctionIndex: index,
            openPath: flag < 0 ? true : undefined, fromPixelScene: false, callback,
            direct: interiorSpawnBiome(data, width, x, y, names) === callback });
        }
        expect(JSON.stringify(actual) === JSON.stringify(expected)).toBe(true);
      }
    }
  }
  expect(rows).toEqual(Int32Array.from(input));
}, 20000);

it('retains independent background callbacks and skips only names without placement handlers', async () => {
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(await loaded);
  const plane = new Uint32Array(70 * 48).fill(1);
  const data = { pixels: plane, heavenPixels: plane, hellPixels: plane };
  const packet = { biomes: ['alpha'], rows: Int32Array.of(0, 100, 100, 0, 0, 120, 100, 1, 0, 150, 100, 2) };
  const run = (handlers: string[]) => {
    const projection = projectSpawns(packet, data, 0, false, [], true, false,
      names, tables, backgrounds, new Set(handlers))!;
    const seen: number[] = [];
    visitProjection(projection, 0, 0, 0, item => seen.push(item.spawnFunctionIndex));
    return seen;
  };
  expect(run([])).toEqual([1]);
  expect(run(['chest', 'skip'])).toEqual([0, 1]);
});

it.each([64, 70])('only rolls edge enemies when all scan probes agree at width %i', async width => {
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(await loaded);
  // Two different RGB values can name the same biome. Edge detection uses
  // the color itself, so the alias must still trigger ordinary resolution.
  const colors = { 1: 'vault', 2: 'vault' };
  const callbacks = { vault: [{ funcName: 'spawn_small_enemies' }] };
  const lists = { vault: { small: [{ prob: 1, entity: 'animals/rat.xml' }] } };
  const x0 = -width * 256;
  function roll(x: number, y: number, different: number[] = []) {
    const pixels = new Uint32Array(width * 48).fill(1);
    for (const id of different) pixels[id] = 2;
    const data = { pixels, heavenPixels: pixels, hellPixels: pixels };
    const packet = { biomes: ['vault'], rows: Int32Array.of(0, x0 + x, y, 0) };
    const result = projectSpawns(packet, data, 0, width === 64, [], true, false,
      colors, callbacks, backgrounds, undefined, { seed: 195331, ng: width === 64 ? 7 : 0, lists })!;
    const native: boolean[] = [];
    visitProjection(result, 0, 0, 0, site => native.push(!!site.enemies));
    expect(native).toHaveLength(1);
    return native[0];
  }
  const left = 15 * width - 1, top = 13 * width, diagonal = 14 * width - 1;
  expect(roll(0, 0)).toBe(true);
  for (const neighbour of [left, top, diagonal]) expect(roll(35, 35, [neighbour])).toBe(false);
  expect(roll(36, 36, [left, top, diagonal])).toBe(true);
  const bottomRight = 15 * width + 1;
  expect(roll(465, 465, [bottomRight])).toBe(true);
  expect(roll(466, 466, [bottomRight])).toBe(false);
  expect(roll(466, 466)).toBe(true);
  expect(roll(100, 17408)).toBe(false);
  // The scan point can step into a new cell. Even a uniform map keeps
  // that decision on the original path.
  expect(roll(100, 512 + 506)).toBe(false);
});

it('declines missing or alternate kernels, malformed packets and unsupported shifts', async () => {
  const plane = new Uint32Array(70 * 48).fill(1);
  const data = { pixels: plane, heavenPixels: plane, hellPixels: plane };
  const run = (row: number[], pw = 0) => projectSpawns({ biomes: ['x'], rows: Int32Array.from(row) },
    data, pw, false, [], true, false, names, tables, backgrounds);
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(undefined);
  expect(run([0, 42, 42, 0])).toBeUndefined();
  const real = await loaded;
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(real);
  expect(run([0, 42, 42, 0])).toBeDefined();
  for (const row of [[0], [-2, 0, 0, 0], [1, 0, 0, 0], [0, 1, 1, -1], [0, 0x7fffffff, 0, 0]])
    expect(run(row)).toBeUndefined();
  expect(run([0, 1, 1, 0], 0.5)).toBeUndefined();
  expect(run([0, 1, 1, 0], 513)).toBeUndefined();
  data.hellPixels = plane.subarray(1);
  expect(run([0, 1, 1, 0])).toBeUndefined();
});
