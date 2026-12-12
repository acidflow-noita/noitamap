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
