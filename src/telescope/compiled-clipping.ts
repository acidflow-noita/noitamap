import type { ClipInputs } from './clipping-transfer';
import { WORLD_TOP, WORLD_HEIGHT } from './terrain-metadata';
import { worldKernel } from './world-kernel';

type Bounds = { x: number; y: number; width: number; height: number };

/** A mask pair is immutable for the lifetime of its worker input planes.
 * Merge only the bytes in those views, including their unaligned tails. */
const merged = new WeakMap<Uint8Array, WeakMap<Uint8Array, Uint8Array>>();
function mergePlanes(bits: Uint8Array, air?: Uint8Array) {
  if (!air?.length || air === bits) return bits;
  if (!bits.length) return air;
  let pairs = merged.get(bits);
  if (!pairs) merged.set(bits, pairs = new WeakMap());
  const hit = pairs.get(air);
  if (hit) return hit;
  const longer = air.length > bits.length ? air : bits;
  const shorter = longer === air ? bits : air;
  const bytes = longer.slice();
  const view = new DataView(shorter.buffer, shorter.byteOffset, shorter.byteLength);
  const count = shorter.length >>> 2;
  const words = new Uint32Array(bytes.buffer, 0, count);
  for (let i = 0; i < count; ++i) words[i] |= view.getUint32(i * 4, true);
  for (let i = count * 4; i < shorter.length; ++i) bytes[i] |= shorter[i];
  pairs.set(air, bytes);
  return bytes;
}

/** Consume the scan worker's compact message directly, without rebuilding
 * a JS object per placement or an array for every chunk. The large bit
 * planes never cross into Wasm. Only the final texture leaves this worker. */
export function compileViewportClipping({ masks, center, owners }: ClipInputs, bounds: Bounds, kernel = worldKernel()) {
  if (!kernel?.clip_grid || Array.isArray(masks) || masks.base !== undefined || center !== 35 ||
      WORLD_HEIGHT !== 48 * 512 || owners.length !== 3 ||
      owners.some(p => p.width !== 70 || !(p.owners instanceof Int16Array) || p.owners.length !== 70 * 48)) return;
  const { rectangles, planes } = masks;
  const n = rectangles.length / 6;
  if (!Number.isInteger(n) || n < 1 || n > 65536 || !planes.length || planes.length > 4096) return;
  try {
    const size = rectangles.byteLength + 3 * 70 * 48 * 2 + planes.length * 4;
    const ptr = kernel.input_ptr(size);
    if (!ptr || ptr % 4) return;
    const dst = new Uint8Array(kernel.memory.buffer, ptr, size);
    dst.set(new Uint8Array(rectangles.buffer, rectangles.byteOffset, rectangles.byteLength));
    let offset = rectangles.byteLength;
    for (const { owners: data } of owners) {
      dst.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), offset);
      offset += data.byteLength;
    }
    const lengths = new Uint32Array(dst.buffer, ptr + offset, planes.length);
    for (let i = 0; i < planes.length; ++i) lengths[i] = planes[i].length;
    const { x, y, width, height } = bounds;
    if (!kernel.clip_grid(n, planes.length, x, y, x + width, y + height, WORLD_TOP)) return;
    // Output contains a header, chunk and placement metadata, packed
    // reference lists, then the original order of distinct plane pairs.
    const start = kernel.output_ptr(), sizeOut = kernel.output_len();
    if (!start || start % 4 || sizeOut % 4 || sizeOut < 24) return;
    const source = new Uint32Array(kernel.memory.buffer, start, sizeOut / 4);
    const [left, top, columns, rows, words, count] = source;
    const bits = columns * rows * 4 + n * 8;
    const end = 6 + bits + count;
    if (end > source.length || words > 4 * 1024 * 1024 || (source.length - end) % 2) return;
    const data = new Uint32Array(bits + words + count);
    data.set(source.subarray(6, 6 + bits));
    data.set(source.subarray(6 + bits, end), bits + words);
    const bytes = new Uint8Array(data.buffer, bits * 4, words * 4);
    let cursor = 0;
    for (let i = end; i < source.length; i += 2) {
      const plane = mergePlanes(planes[source[i]], planes[source[i + 1]]);
      bytes.set(plane, cursor);
      cursor += Math.ceil(plane.length / 4) * 4;
    }
    if (cursor !== bytes.length) return;
    return { data, left: left | 0, top: top | 0, columns, rows };
  } catch { return; }
}
