import Flatbush from 'flatbush';
import type { WorldKernel } from './world-kernel';

const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Dense sets use 32-bit indices in the Flatbush v3 format. Keep small sets
 * and old kernels on Flatbush directly. Never publish a borrowed memory view. */
export function nativeMarkerBounds(bounds: Float64Array, engine?: WorldKernel) {
  if (!littleEndian || !engine?.marker_bounds || bounds.length % 4 ||
      bounds.length < 16_384 * 4 || bounds.length > 262_144 * 4) return;
  try {
    const count = bounds.length / 4, size = bounds.byteLength;
    const input = engine.input_ptr(size);
    if (!input) return;
    new Uint8Array(engine.memory.buffer, input, size).set(new Uint8Array(bounds.buffer, bounds.byteOffset, size));
    if (engine.marker_bounds() !== 1) return;
    const offset = engine.output_ptr();
    let nodes = count;
    for (let n = count; n > 1;) { n = Math.ceil(n / 16); nodes += n; }
    const bytes = 40 + 36 * nodes;
    if (!offset || engine.output_len() !== bytes) return;
    const memory = engine.memory.buffer;
    const info = new DataView(memory, offset, bytes);
    if (info.getUint32(32, true) !== 0x001038fb || info.getUint32(36, true) !== count) return;
    const originX = info.getFloat64(0, true), originY = info.getFloat64(8, true);
    const bboxWidth = info.getFloat64(16, true), bboxHeight = info.getFloat64(24, true);
    if (![originX, originY, bboxWidth, bboxHeight].every(Number.isFinite) || bboxWidth <= 0 || bboxHeight <= 0) return;
    return { data: memory.slice(offset + 32, offset + bytes), originX, originY, bboxWidth, bboxHeight };
  } catch { return; }
}

/** World-space rectangles in marker order. Clicks and tile queries use the
 * same padded local coordinates as the OpenSeadragon layer. */
export function indexMarkerBounds(bounds: Float64Array, engine?: WorldKernel) {
  const native = nativeMarkerBounds(bounds, engine);
  if (native) return native;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < bounds.length; i += 4) {
    if (bounds[i] < minX) minX = bounds[i];
    if (bounds[i + 1] < minY) minY = bounds[i + 1];
    if (bounds[i + 2] > maxX) maxX = bounds[i + 2];
    if (bounds[i + 3] > maxY) maxY = bounds[i + 3];
  }
  const originX = bounds.length ? minX - 50 : 0, originY = bounds.length ? minY - 50 : 0;
  const index = new Flatbush(bounds.length / 4 || 1);
  for (let i = 0; i < bounds.length; i += 4) {
    index.add(bounds[i] - originX, bounds[i + 1] - originY, bounds[i + 2] - originX, bounds[i + 3] - originY);
  }
  if (!bounds.length) index.add(0, 0, 0, 0);
  index.finish();
  return { data: index.data as ArrayBuffer, originX, originY,
    bboxWidth: bounds.length ? maxX + 50 - originX : 1, bboxHeight: bounds.length ? maxY + 50 - originY : 1 };
}
