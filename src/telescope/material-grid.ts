import { worldKernel, type WorldKernel } from './world-kernel';
import type { WorldMaterialLattice } from './world-material-sampler';

// lattice_builder.js assigns both planes inside the same claimed chunks.
// Boundaries truncate independently, so every fifth span gets 52 samples.
const sample = (chunk: number) => Math.trunc(chunk * 512 / 10);
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const slots = 1024;
const colors = 256;

export function gridLayout({ GW, GH, chunkCovered }: Omit<WorldMaterialLattice, 'cov' | 'mat'>, width: number, height: number) {
  if (!Number.isInteger(width) || width < 1 || width > 70 || !Number.isInteger(height) || height < 1 || height > 48 ||
      GW !== sample(width) || GH !== sample(height) || !(chunkCovered instanceof Uint8Array) ||
      chunkCovered.length !== width * height) return;
  const spans = [];
  let count = 0;
  for (let y = 0; y < height; y++) {
    const top = sample(y), end = sample(y + 1);
    for (let x = 0; x < width;) {
      const covered = chunkCovered[y * width + x];
      if (covered > 1) return;
      const start = sample(x);
      do { x++; } while (x < width && chunkCovered[y * width + x] === covered);
      const length = sample(x) - start;
      spans.push({ start: top * GW + start, end: end * GW + start, length, covered });
      if (covered) count += (end - top) * length;
    }
  }
  return { count, spans };
}

// Unknown payloads in a region marked as empty must still reach the disk
// and the shader. Inspect raw bits so a signed zero is never discarded.
function empty(raw: Uint32Array, mat: Uint16Array, start: number, end: number) {
  let i = start;
  for (; i + 7 < end; i += 8) {
    if (raw[i] | raw[i+1] | raw[i+2] | raw[i+3] | raw[i+4] | raw[i+5] | raw[i+6] | raw[i+7] |
        mat[i] | mat[i+1] | mat[i+2] | mat[i+3] | mat[i+4] | mat[i+5] | mat[i+6] | mat[i+7]) return false;
  }
  for (; i < end; i++) if (raw[i] | mat[i]) return false;
  return true;
}

/** Keep the original dense planes in the terrain worker for liquids and
 * plants. Only copy the claimed row spans to Wasm, in scanline order, so
 * the kernel can emit both cache runs and the final GPU colors in one pass. */
export function buildIndexedMaterialGrid(lattice: WorldMaterialLattice, kernel = worldKernel()) {
  if (!littleEndian || !kernel) return;
  const { GW, GH, cov, mat } = lattice;
  const plan = gridLayout(lattice, Math.round(GW * 10 / 512), Math.round(GH * 10 / 512));
  if (!plan?.count || !(cov instanceof Float32Array) || cov.length !== GW * GH ||
      !(mat instanceof Uint16Array) || mat.length !== cov.length) return;
  const { count, spans } = plan;
  const rows = spans.reduce((n, s) => n + (s.covered ? (s.end - s.start) / GW : 0), 0);
  try {
    const input = kernel.input_ptr(rows * 8 + count * 6);
    if (!input || input % 4) return;
    const buffer = kernel.memory.buffer, raw = new Uint32Array(cov.buffer, cov.byteOffset, cov.length);
    const ranges = new Uint32Array(buffer, input, rows * 2);
    const words = new Uint32Array(buffer, input + rows * 8, count);
    const ids = new Uint16Array(buffer, input + rows * 8 + count * 4, count);
    let cursor = 0, at = 0;
    for (let first = 0; first < spans.length;) {
      const band = spans[first];
      let last = first + 1;
      while (last < spans.length && spans[last].start < band.start + GW) last++;
      for (let offset = 0; offset < band.end - band.start; offset += GW) {
        for (let i = first; i < last; i++) {
          const span = spans[i], left = offset + span.start, right = left + span.length;
          if (!span.covered) {
            if (!empty(raw, mat, left, right)) return;
            continue;
          }
          ranges[at++] = left;
          ranges[at++] = span.length;
          words.set(raw.subarray(left, right), cursor);
          ids.set(mat.subarray(left, right), cursor);
          cursor += span.length;
        }
      }
      first = last;
    }
    if (cursor !== count || at !== rows * 2) return;
    const tokens = kernel.material_grid(GW, GH, rows);
    return readMaterialGrid(kernel, input, rows, count, GW, cov.length, tokens);
  } catch { /* Use the reference encoder if the browser refuses an allocation. */ }
}

export function readMaterialGrid(kernel: WorldKernel, input: number, rows: number, count: number,
  GW: number, cells: number, tokens: number) {
  if (!tokens || tokens > Math.ceil(cells / 8)) return;
  // Both allocations still hold this call's data, but Wasm may have grown
  // its memory. Reacquire all views before expanding the sparse indices.
  const memory = kernel.memory.buffer, base = kernel.output_ptr();
  const height = 2 * Math.ceil(GW / 8), pixels = colors * height;
  const indicesAt = slots * 6 + pixels * 4;
  const runsAt = indicesAt + Math.ceil(count / 4) * 4;
  if (!base || base % 4 || kernel.output_len() !== runsAt + Math.ceil(tokens / 2) * 4) return;
  const indices = new Uint8Array(cells);
  const sparse = new Uint8Array(memory, base + indicesAt, count);
  const order = new Uint32Array(memory, input, rows * 2);
  let cursor = 0;
  for (let i = 0; i < order.length; i += 2) {
    const end = cursor + order[i+1];
    indices.set(sparse.subarray(cursor, end), order[i]);
    cursor = end;
  }
  const encoded = {
    coverage: new Uint32Array(memory, base, slots).slice(),
    materials: new Uint16Array(memory, base + slots * 4, slots).slice(),
    runs: new Uint16Array(memory, base + runsAt, tokens).slice(),
  };
  const data = new Float32Array(new Uint32Array(memory, base + slots * 6, pixels).slice().buffer);
  performance.mark?.('noitamap.worldgen.material-grid');
  return { encoded, pairs: { width: colors, height, data, indices } };
}
