import { beforeAll, expect, it } from 'vitest';
import { readFile } from 'node:fs/promises';
import Flatbush from 'flatbush';
import { instantiateWorldKernel, type WorldKernel } from '../src/telescope/world-kernel';
import { indexMarkerBounds, nativeMarkerBounds } from '../src/telescope/marker-bounds';

let kernel: WorldKernel;
beforeAll(async () => {
  kernel = await instantiateWorldKernel(Uint8Array.from(await readFile('src/telescope/worldgen.wasm')).buffer);
  expect(typeof kernel.marker_bounds).toBe('function');
});

function rectangles(rows: number, kind = 0) {
  let seed = rows;
  const roll = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  // Scan outputs borrow part of a larger allocation. Check the byte offset.
  const values = new Float64Array(rows * 4 + 8).subarray(3, 3 + rows * 4);
  for (let i = 0; i < rows; i++) {
    let x = roll() * 107520 - 53760, y = roll() * 24576 - 7168;
    let w = roll() * 42, h = roll() * 36;
    if (kind === 1) { x = -5; y = -7; w = h = 0; }
    if (kind === 2) { x = (i % 15) * 32; y = (i / 19 | 0) * 16; w = h = 9; }
    if (kind === 3) { x = i / 3 | 0; y = 0; w = h = 36; }
    values.set([x, y, x + w, y + h], i * 4);
  }
  return values;
}

function match(candidate: ReturnType<typeof indexMarkerBounds>, expected: ReturnType<typeof indexMarkerBounds>) {
  const { data: a, ...x } = candidate, { data: b, ...y } = expected;
  expect(x).toEqual(y);
  expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).toBe(0);
  const first = Flatbush.from(a), second = Flatbush.from(b);
  for (const [left, top] of [[0, 0], [53710, 7010], [17920, 9200], [38300, 10000]]) {
    expect(first.search(left, top, left + 170, top + 110)).toEqual(second.search(left, top, left + 170, top + 110));
    expect(first.neighbors(left, top, 19)).toEqual(second.neighbors(left, top, 19));
  }
}

it('matches the entire Flatbush packet including tied hits and partial branches', () => {
  for (const n of [16384, 16385, 39047, 65537]) for (const kind of [0, 1, 2]) {
    const values = rectangles(n, kind);
    const original = values.slice();
    const native = nativeMarkerBounds(values, kernel);
    expect(native).toBeDefined();
    // The resulting bytes must survive input, output and memory growth.
    kernel.input_ptr(4 * 1024 * 1024);
    kernel.marker_bounds!();
    expect(Buffer.compare(Buffer.from(original.buffer), Buffer.from(values.buffer, values.byteOffset, values.byteLength))).toBe(0);
    match(native!, indexMarkerBounds(original));
  }
}, 30000);

it('keeps the reference path on highly imbalanced inputs and small groups', () => {
  for (const n of [0, 16383, 16384]) {
    const values = rectangles(n, 3);
    expect(nativeMarkerBounds(values, kernel)).toBeUndefined();
    match(indexMarkerBounds(values, kernel), indexMarkerBounds(values));
  }
});

it('declines malformed rectangles, excess input, old modules and invalid output', () => {
  const valid = rectangles(16384);
  for (const v of [NaN, Infinity, 1e40, valid[2] + 1]) {
    const bad = valid.slice();
    bad[0] = v;
    expect(nativeMarkerBounds(bad, kernel)).toBeUndefined();
  }
  expect(nativeMarkerBounds(new Float64Array(262145 * 4), kernel)).toBeUndefined();
  expect(nativeMarkerBounds(new Float64Array(16384 * 4 + 1), kernel)).toBeUndefined();
  const old = { ...kernel };
  delete old.marker_bounds;
  expect(nativeMarkerBounds(valid, old)).toBeUndefined();
  for (const patch of [
    { input_ptr: () => 0 }, { output_ptr: () => -1 }, { output_len: () => 1 },
    { marker_bounds: () => { throw Error('interrupted'); } }, { marker_bounds: () => 0 },
    { output_ptr: () => 8 },
  ]) expect(nativeMarkerBounds(valid, { ...kernel, ...patch })).toBeUndefined();
});
