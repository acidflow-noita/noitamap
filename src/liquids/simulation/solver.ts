import flow from '../../telescope/material-flow.json';

type Box = { x: number; y: number; width: number; height: number };
type Kernel = {
  memory: WebAssembly.Memory;
  kernel_version(): number;
  prepare(width: number, height: number, kinds: number): number;
  classes(): number;
  profiles(): number;
  settle(x: number, y: number, right: number, bottom: number, parity: number, air: number): number;
  edits(): number;
};

const MARGIN = 256;
const INDEX_MASK = 0x3fffff;
// Match the five native f32 fields. Keep this tiny lookup in the worker
// rather than loading the complete material catalogue on every seed.
const profiles = new Float32Array(flow.byCode.flatMap(index => flow.profiles[index]));
let pending: Promise<Kernel | undefined> | undefined;

async function openKernel(): Promise<Kernel | undefined> {
  if (typeof WebAssembly !== 'object') return;
  const url = new URL('./kernel.wasm', import.meta.url);
  const response = await fetch(url, { cache: 'force-cache', signal: AbortSignal.timeout(8000) });
  if (!response.ok) return;
  const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
  const kernel = instance.exports as unknown as Kernel;
  return kernel.kernel_version() === 2 ? kernel : undefined;
}

export function warmSolver() {
  return pending ??= openKernel().catch(() => undefined);
}

function valid(b: Box) {
  return Number.isSafeInteger(b.x) && Number.isSafeInteger(b.y) &&
    Number.isSafeInteger(b.width) && Number.isSafeInteger(b.height) && b.width > 0 && b.height > 0;
}

/** Optional, worker-only equilibrium preview. Zero marks unknown or protected
 * cells. Each edit contains the original top-down source index in the low
 * 22 bits and material ID + 1 in the high 10 bits. No partial results. */
export async function solve(source: Uint16Array, bounds: Box, view: Box, kind: Uint8Array,
  air: number, fallback?: () => Uint8Array): Promise<Uint32Array<ArrayBuffer> | undefined> {
  if (!valid(bounds) || !valid(view) || source.length !== bounds.width * bounds.height ||
      source.length > INDEX_MASK + 1 || kind.length > 1024 || kind[0] !== 0 ||
      !Number.isInteger(air) || air < 1 || kind[air] !== 1) return;
  const x = view.x - bounds.x, y = view.y - bounds.y;
  const x1 = x + view.width, y1 = y + view.height;
  if (x < 0 || y < 0 || x1 > bounds.width || y1 > bounds.height) return;

  const left = Math.max(0, x - MARGIN), right = Math.min(bounds.width, x1 + MARGIN);
  const top = Math.max(0, y - MARGIN), bottom = Math.min(bounds.height, y1 + MARGIN);
  const pitch = right - left + 2, rows = bottom - top + 2;
  if (pitch * rows > 3_000_000) return;
  const task = warmSolver();
  const kernel = await task;
  if (!kernel) {
    if (pending === task) pending = undefined;
    return;
  }

  try {
    // Keep prepare, copy, solve and output extraction synchronous. Concurrent
    // requests share the download but cannot overwrite each other's windows.
    const ptr = kernel.prepare(pitch, rows, kind.length);
    if (!ptr) return;
    const cells = new Uint16Array(kernel.memory.buffer, ptr, pitch * rows);
    new Uint8Array(kernel.memory.buffer, kernel.classes(), kind.length).set(kind);
    if (kind.length >= flow.byCode.length)
      new Float32Array(kernel.memory.buffer, kernel.profiles(), profiles.length).set(profiles);
    for (let row = top; row < bottom; row++) {
      const i = row * bounds.width + left;
      cells.set(source.subarray(i, i + pitch - 2), (row - top + 1) * pitch + 1);
    }
    const count = kernel.settle(x - left + 1, y - top + 1, x1 - left + 1, y1 - top + 1,
      (left + bounds.x) & 1, air);
    if (count < 0 && fallback) return solve(source, bounds, view, fallback(), air);
    if (count < 0 || count > source.length) return;

    // Linear memory can grow during settling. Copy only the edits into a
    // transferable buffer and remove the crop's one-cell sentinel border.
    const packed = new Uint32Array(kernel.memory.buffer, kernel.edits(), count);
    const output = new Uint32Array(count);
    const offset = (top - 1) * bounds.width + left - 1;
    for (let i = 0; i < count; i++) {
      const word = packed[i], local = word & INDEX_MASK;
      const index = offset + Math.floor(local / pitch) * bounds.width + local % pitch;
      output[i] = (word & ~INDEX_MASK) | index;
    }
    return output;
  } catch {
    // A trapped instance must never be reused by the worker.
    if (pending === task) pending = undefined;
    return;
  }
}
