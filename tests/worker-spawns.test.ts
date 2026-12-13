import { expect, it } from 'vitest';
import { isWorkerSpawns, packWorkerSpawns, unpackWorkerSpawns } from '../src/telescope/worker-spawns';

const spawn = { sourceBiome: 'coalmine', x: -513, y: 771, spawnFunctionIndex: 2 };

it('transfers a layout once and keeps spawn order, duplicates and coordinates on every worker', () => {
  const original = [spawn, { ...spawn, x: 0, sourceBiome: 'winter_caves', spawnFunctionIndex: 0 },
    { ...spawn, x: -2147483648, y: 2147483647 }, { ...spawn }];
  const packet = packWorkerSpawns(original);
  if (Array.isArray(packet)) throw Error('Expected a packed layout');
  expect(packet.biomes).toEqual(['coalmine', 'winter_caves']);
  const shared = structuredClone(packet, { transfer: [packet.rows.buffer] });
  expect(packet.rows.byteLength).toBe(0);
  expect(isWorkerSpawns(shared)).toBe(true);
  for (let i = 0; i < 3; i++) {
    const copy = unpackWorkerSpawns(structuredClone(shared));
    expect(copy).toStrictEqual(original);
    copy[0].x = 0;
  }
  // The local scanner can still recover after a worker fails.
  expect(unpackWorkerSpawns(shared)).toStrictEqual(original);
  expect(unpackWorkerSpawns(packWorkerSpawns([]))).toEqual([]);
});

it('keeps non-integer, extended and alternate records lossless', () => {
  for (const extra of [{ x: 0.5 }, { y: -0 }, { spawnFunctionIndex: 2 ** 32 }, { extra: true }]) {
    const original = [spawn, { ...spawn, ...extra }];
    expect(packWorkerSpawns(original)).toBe(original);
    expect(unpackWorkerSpawns(original)).toBe(original);
  }
});

it('preserves open and enclosed Mines sites without enlarging the worker rows', () => {
  const original = [{ ...spawn, openPath: true as const }, spawn, { ...spawn, sourceBiome: 'other' }];
  const packet = packWorkerSpawns(original);
  if (Array.isArray(packet)) throw Error('Expected packed rows');
  expect(packet.rows.byteLength).toBe(3 * 16);
  expect(unpackWorkerSpawns(structuredClone(packet))).toStrictEqual(original);
});

it('rejects incomplete packets and invalid biome indices', () => {
  expect(isWorkerSpawns(null)).toBe(false);
  expect(isWorkerSpawns({ biomes: [], rows: new Int32Array(5) })).toBe(false);
  expect(isWorkerSpawns({ biomes: [], rows: new Uint32Array(4) })).toBe(false);
  expect(() => unpackWorkerSpawns({ biomes: [], rows: new Int32Array(4) })).toThrow('biome index');
});

it('shortcuts only interior positions where both spawn lookups see the same column and row', async () => {
  const { interiorSpawnBiome } = await import('../src/telescope/worker-spawns');
  const scan = (w: number) => {
    const phase = (((Math.floor(w / 512) * 512) % 10) + 10) % 10;
    const base = (((phase - w) % 10) + 10) % 10;
    return w + (base >= 5 ? base : base + 10);
  };
  for (const width of [64, 70]) {
    const pixels = Uint32Array.from({ length: width * 48 }, (_, i) => 0xff000000 | i);
    const names = Object.fromEntries(Array.from(pixels, (color, i) => [color & 0xffffff, String(i)]));
    const base = { pixels, heavenPixels: new Uint32Array(pixels.length).fill(5),
      hellPixels: new Uint32Array(pixels.length).fill(7) };
    let checked = 0;
    for (const origin of [-16777216, -35840, -512, 0, 32760, 16777216]) {
      for (let i = 0; i < 512; i++) {
        const x = origin + i, y = 256;
        const local = scan(x) - 512 * Math.floor(x / 512);
        const want = local >= 42 && local <= 470;
        const cx = (((Math.floor(x / 512) + width / 2) % width) + width) % width;
        expect(interiorSpawnBiome(base, width, x, y, names)).toBe(want ? String(14 * width + cx) : undefined);
        if (want) checked++;
      }
    }
    expect(checked).toBe(430 * 6);
    expect(interiorSpawnBiome(base, width, -300, -22272, names)).toBe('5');
    expect(interiorSpawnBiome(base, width, 300, 23296, names)).toBe('7');
    expect(interiorSpawnBiome(base, width, 300, 256, {})).toBeNull();
    expect(interiorSpawnBiome(base, width, 300.5, 256, names)).toBeUndefined();
    expect(interiorSpawnBiome({ ...base, hellPixels: pixels }, width, 300, 23296, names)).toBeUndefined();
  }
});
