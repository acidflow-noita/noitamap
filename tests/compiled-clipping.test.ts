import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { compileViewportClipping } from '../src/telescope/compiled-clipping';
import { ClipPlanes, packClipInputs, resolveClipInputs, unpackClipInputs } from '../src/telescope/clipping-transfer';
import { packViewportClipping } from '../src/telescope/gpu-viewport-compositor';
import { worldBounds } from '../src/telescope/viewport-clipping-key';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';
import type { TerrainViewportInputs } from '../src/telescope/terrain-viewport-compositor';

const kernel = instantiateWorldKernel(Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer);
const bounds = worldBounds(70, [-1, 0, 1]);
const owners = [3, 7, 11].map(step => ({
  width: 70, owners: Int16Array.from({ length: 70 * 48 }, (_, i) => (i % step) - 3),
}));

it('matches every GPU word on wrapped worlds, fractional ties, overlapping masks and reused planes', async () => {
  const wasm = await kernel;
  const sender = new ClipPlanes(), receiver: Uint8Array[] = [];
  const raw = Uint8Array.from({ length: 8192 }, (_, i) => i * 7 + Math.floor(i / 5));
  const planes = Array.from({ length: 50 }, (_, i) => raw.subarray(i * 7 + 1, i * 11 + 1));
  for (let round = 0; round < 4; ++round) {
    const masks: TerrainViewportInputs['masks'] = [];
    const sameBytes = planes[1].slice();
    for (let i = 0; i < (round ? 10247 : 65); ++i) {
      const delta = [-.5, .125, .49999, 0, .50001, -1, 1, 0.0000001][i % 8];
      masks.push({
        x: i === 0 ? -0 : (i * 137 % 854 - 427) * 128 + delta,
        y: (i * 79 % 1174 - 504) * 64 - delta,
        width: [1, 64, 512, 513, 1024, 440, 173, 1766][i % 8],
        height: [1, 128, 512, 220, 2033, 48][i % 6],
        bits: i % 29 ? planes[(i * 5 + round) % planes.length] : sameBytes,
        airBits: i % 11 ? planes[(i * 3 + round) % planes.length] : undefined,
      });
    }
    const input = { owners, masks, center: 35 };
    const frame = round === 2 ? worldBounds(70, [0]) : bounds;
    const packet = packClipInputs(input, sender);
    const resolved = resolveClipInputs(structuredClone(packet.inputs, { transfer: packet.transfer }), receiver);
    const native = compileViewportClipping(resolved, frame, wasm);
    expect(native).toBeDefined();
    const { data, ...meta } = native!;
    const { data: old, ...original } = await packViewportClipping(input, frame, new AbortController().signal);
    expect(meta).toEqual(original);
    expect(Buffer.compare(Buffer.from(data.buffer), Buffer.from(old.buffer))).toBe(0);
    expect(data.buffer).not.toBe(wasm.memory.buffer);
    if (round === 1) sender.reset();
  }
});

it('leaves a refused transfer intact for the ordinary encoder, including the next cache delta', async () => {
  const wasm = await kernel;
  const cache = new ClipPlanes(), resident: Uint8Array[] = [];
  const storage = Uint8Array.from({ length: 90 }, (_, i) => i * 83);
  const masks = Array.from({ length: 33 }, (_, i) => ({
    x: i - 9.5, y: i + .125, width: 7, height: 6,
    bits: storage.subarray(1, 1 + i), airBits: storage.subarray(43, 78 - i),
  }));
  const input = { masks, center: 35, owners };
  const packet = resolveClipInputs(packClipInputs(input, cache).inputs, resident);
  expect(compileViewportClipping({ ...packet, center: 34 }, bounds, wasm)).toBeUndefined();
  expect(compileViewportClipping({ ...packet, owners: [] }, bounds, wasm)).toBeUndefined();
  expect(compileViewportClipping(packet, { ...bounds, width: 5000000 }, wasm)).toBeUndefined();
  expect(unpackClipInputs(packet)).toEqual(input);
  const next = packClipInputs(input, cache);
  expect(next.transfer).toHaveLength(1);
  const packed = compileViewportClipping(resolveClipInputs(next.inputs, resident), bounds, wasm);
  expect(resident).toHaveLength(66);
  const expected = await packViewportClipping(input, bounds, new AbortController().signal);
  expect(Buffer.compare(Buffer.from(packed!.data.buffer), Buffer.from(expected.data.buffer))).toBe(0);
});
