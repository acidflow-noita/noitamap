import { it, expect } from 'vitest';
import { packClipInputs, unpackClipInputs } from '../src/telescope/clipping-transfer';
import { packViewportClipping } from '../src/telescope/gpu-viewport-compositor';
import type { TerrainViewportInputs } from '../src/telescope/terrain-viewport-compositor';

const owner = { width: 70, owners: new Int16Array(70 * 48) };
const inputs: TerrainViewportInputs = { masks: [], center: 35, owners: [owner, owner, owner] };
const bounds = { x: -1024, y: -512, width: 2048, height: 1024 };

it('transfers only distinct views without detaching the original scene archive', () => {
  const data = new Uint8Array(40000).fill(253);
  const bits = data.subarray(31, 38), airBits = data.subarray(67, 75);
  const masks = [
    { x: 0.5, y: -500.25, width: 7, height: 8, bits, airBits },
    { x: 200, y: 0.5, width: 7, height: 8, bits },
    { x: -0, y: 5, width: 7, height: 8, bits: data.subarray(31, 38), airBits },
  ];
  const packet = packClipInputs({ ...inputs, masks, worldCacheKey: 'active', clippingVariant: 'regular' });
  expect(packet.transfer).toHaveLength(2);
  expect(packet.transfer[1]).toHaveProperty('byteLength', 24);
  const restored = unpackClipInputs(structuredClone(packet.inputs, { transfer: packet.transfer }));
  expect(restored.worldCacheKey).toBe('active');
  expect(restored.clippingVariant).toBe('regular');
  expect(restored.masks).toEqual(masks);
  expect(restored.masks[0].bits).toBe(restored.masks[1].bits);
  expect(restored.masks[0].bits).not.toBe(restored.masks[2].bits);
  expect(restored.masks[0].airBits).toBe(restored.masks[2].airBits);
  expect(data.byteLength).toBe(40000);
  expect(data[31]).toBe(253);
  expect(packet.transfer[0]).toHaveProperty('byteLength', 0);
  expect(packet.transfer[1]).toHaveProperty('byteLength', 0);
});

it('packs the same unsigned material and force-air words from unaligned differently sized ranges', async () => {
  const storage = Uint8Array.from({ length: 130 }, (_, i) => (i * 123 + 81) & 255);
  const masks = Array.from({ length: 32 }, (_, i) => ({
    x: i - 10.5, y: 1.25, width: 7, height: i + 1,
    bits: storage.subarray(1, 1 + i), airBits: i % 5 ? storage.subarray(33, 63 - i + 1) : undefined,
  }));
  masks.push({ ...masks[5], x: 300 });
  const original = { ...inputs, masks };
  const packet = packClipInputs(original);
  const copy = unpackClipInputs(structuredClone(packet.inputs, { transfer: packet.transfer }));
  const signal = new AbortController().signal;
  const expected = await packViewportClipping(original, bounds, signal);
  const packed = await packViewportClipping(copy, bounds, signal);
  expect(packed).toEqual(expected);
  const { rows, columns, data } = packed;
  const index = rows * columns * 4;
  const start = (i: number) => data[index + i * 8 + 4];
  expect(start(32)).toBe(start(5));
  for (const [i, m] of masks.entries()) {
    const length = Math.max(m.bits.length, m.airBits?.length ?? 0);
    const words = Math.ceil(length / 4);
    expect(data[index + i * 8 + 5]).toBe(words);
    for (let n = 0; n < words; n++) {
      let reference = 0;
      for (let b = 0; b < 4; b++) {
        const at = n * 4 + b;
        reference |= ((m.bits[at] ?? 0) | (m.airBits?.[at] ?? 0)) << (8 * b);
      }
      expect(data[start(i) + n]).toBe(reference >>> 0);
    }
  }
});

it('keeps clip planes on one worker while packing the same complete GPU texture across seeds', async () => {
  const { ClipPlanes } = await import('../src/telescope/clipping-transfer');
  const cache = new ClipPlanes(), resident: Uint8Array[] = [];
  const bits = Uint8Array.of(0, 123, 250, 4, 234), airBits = Uint8Array.of(32, 91, 12, 44, 0);
  const signal = new AbortController().signal;
  for (let seed = 0; seed < 4; seed++) {
    // A different view always gets its own identity, even with equal bytes.
    const current = seed === 2 ? bits.slice() : bits;
    const masks = [
      { x: seed + 0.5, y: 0, width: 8, height: 5, bits: current, airBits },
      { x: 500 - seed, y: 50, width: 8, height: 5, bits, airBits },
    ];
    const source = { ...inputs, masks };
    const packet = packClipInputs(source, cache);
    expect(packet.transfer).toHaveLength(seed === 0 || seed === 2 ? 2 : 1);
    const received = unpackClipInputs(structuredClone(packet.inputs, { transfer: packet.transfer }), resident);
    expect(received).toEqual(source);
    expect(await packViewportClipping(received, bounds, signal)).toEqual(await packViewportClipping(source, bounds, signal));
  }
  const masks = [{ x: 0, y: 0, width: 8, height: 5, bits, airBits }];
  const reused = packClipInputs({ ...inputs, masks }, cache);
  expect(() => unpackClipInputs(reused.inputs, [])).toThrow(/stale/i);
  cache.reset();
  const reset = packClipInputs({ ...inputs, masks }, cache);
  expect(unpackClipInputs(reset.inputs, resident).masks).toEqual(masks);
  expect(resident).toHaveLength(2);
});
