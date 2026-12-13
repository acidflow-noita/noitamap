import { expect, it } from 'vitest';
import { buildSinHashAndGrids, MOD_GRID_KEYS } from '../lib/noita-telescope-vm/js/gl/engine_resources.js';
import { packCaves, unpackCaves } from '../src/telescope/terrain-cave-cache';

it.each([0, 1, 195331, 786433191, 2147483647, 4294967295])(
  'replays all shader words including rounded sine values and the original cave slot order for %i', seed => {
    expect(MOD_GRID_KEYS).toEqual(['$biome_desert', '$biome_pyramid', '$biome_winter', '_EMPTY_']);
    const input = buildSinHashAndGrids(seed);
    const before = Buffer.from(new Uint8Array(input.data.buffer));
    const snapshot = structuredClone(packCaves(seed, input)!);
    expect(snapshot.words.byteLength).toBeLessThan(input.data.byteLength / 4);
    const restored = unpackCaves(seed, snapshot)!;
    expect(restored.width).toBe(input.width);
    expect(restored.height).toBe(input.height);
    expect(Buffer.compare(Buffer.from(input.data.buffer), before)).toBe(0);
    expect(Buffer.compare(Buffer.from(restored.data.buffer), before)).toBe(0);
    structuredClone(restored, { transfer: [restored.data.buffer] });
    expect(Buffer.compare(Buffer.from(unpackCaves(seed, snapshot)!.data.buffer), before)).toBe(0);
  });

it('preserves signed zero, subnormal and NaN payloads on the grid without retaining a detached texture', () => {
  const input = buildSinHashAndGrids(66);
  const words = new Uint32Array(input.data.buffer);
  words.set([0x80000000, 1, 0xffc54321, 0x7fa12345], 512 * 1024);
  const snapshot = packCaves(66, input)!;
  const sent = structuredClone(input, { transfer: [input.data.buffer] });
  expect(Buffer.compare(Buffer.from(unpackCaves(66, snapshot)!.data.buffer), Buffer.from(sent.data.buffer))).toBe(0);
});

it('declines unknown dimensions, other seeds, malformed runs and records from incompatible versions', () => {
  const source = buildSinHashAndGrids(30);
  const stored = packCaves(30, source)!;
  expect(packCaves(-1, source)).toBeUndefined();
  expect(packCaves(30, { ...source, width: 512 })).toBeUndefined();
  expect(unpackCaves(31, stored)).toBeUndefined();
  expect(unpackCaves(30, undefined)).toBeUndefined();
  expect(unpackCaves(30, { ...stored, version: 2 as any })).toBeUndefined();
  expect(unpackCaves(30, { ...stored, words: stored.words.slice(1) })).toBeUndefined();
});
