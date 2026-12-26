import { worldKernel, type WorldKernel } from './world-kernel';

// Color, noise flag, owner and the absolute coordinates fully determine a
// patch. No seed-dependent materials, textures or pixel buffers are cached.
const edges = new Map<string, Uint32Array>();
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const maxEntries = 12;
const maxPositions = 512 * 512 - 429 * 429;

export function mountainEdgePositions(sx: number, sy: number, columns: number, rows: number, stub: number,
  neighbors: Uint32Array, kernel: WorldKernel | undefined = worldKernel()): Uint32Array | undefined {
  if (!kernel?.mountain_edges || !littleEndian || neighbors.length !== 18 ||
      !Number.isInteger(sx) || !Number.isInteger(sy) || sx % 512 || sy % 512 ||
      Math.abs(sx) > 500000 || sy < 0 || sy >= 48 * 512 ||
      !Number.isInteger(stub) || stub < -1 || stub > 16383) return;
  const key = [sx, sy, columns, rows, stub, ...neighbors].join('/');
  const cached = edges.get(key);
  if (cached) {
    edges.delete(key);
    edges.set(key, cached);
    return cached;
  }
  try {
    const ptr = kernel.input_ptr(neighbors.byteLength + 1024 * 8);
    if (!ptr || ptr % 4) return;
    new Uint32Array(kernel.memory.buffer, ptr, neighbors.length).set(neighbors);
    // Keep the host's exact transcendental results at negative and positive
    // world positions. The ABI only guarantees 4-byte buffer alignment.
    const axes = new DataView(kernel.memory.buffer, ptr + neighbors.byteLength, 1024 * 8);
    for (let i = 0; i < 512; i++) {
      axes.setFloat64(i * 8, Math.cos((sx + i) * .005) * 30, true);
      axes.setFloat64((512 + i) * 8, Math.sin((sy + i) * .005) * 30, true);
    }
    if (!kernel.mountain_edges(sx, sy, columns, rows, stub + 1)) return;
    const out = kernel.output_ptr(), bytes = kernel.output_len();
    if (!out || out % 4 || bytes % 4 || bytes > maxPositions * 4) return;
    const positions = new Uint32Array(kernel.memory.buffer, out, bytes / 4).slice();
    if (edges.size >= maxEntries) edges.delete(edges.keys().next().value!);
    edges.set(key, positions);
    return positions;
  } catch { return; }
}
