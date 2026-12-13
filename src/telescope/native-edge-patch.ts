import { EDGE_DECAL_HALO } from 'noita-telescope-full-pixels/edge_decals.js';
import { createGenerationCheckpoint } from './generation-task';
import { WORLD_TOP } from './terrain-metadata';
import { pairOffset } from './terrain-upload-codec';
import type { SampledLattice } from './world-material-sampler';

/** Each slot only needs the lattice under this native patch and its halo.
 * Retain absolute sample coordinates to preserve noise across repeated worlds. */
export function edgeLatticeWindow(lattice: SampledLattice, worldSize: number, x: number, y: number,
  width: number, height: number) {
  // Sixteen cells cover the largest shipped Wang warp, rounding and interpolation.
  const margin = 16, pad = EDGE_DECAL_HALO;
  const left = Math.floor((x + worldSize * 256 - pad) / 10) - margin;
  const top = Math.floor((y - WORLD_TOP - pad) / 10) - margin;
  const cols = Math.ceil((x + width + worldSize * 256 + pad) / 10) + margin - left;
  const rows = Math.ceil((y + height - WORLD_TOP + pad) / 10) + margin - top;
  const cov = new Float32Array(cols * rows), mat = new Uint16Array(cols * rows);
  const { GW, GH } = lattice;
  const wrap = (n: number, size: number) => (n % size + size) % size;
  if ('pairs' in lattice) {
    // Expand only the requested halo. Copy coverage as words to preserve
    // signed zero and every floating-point bit through the worker handoff.
    const { pairs } = lattice;
    const source = new Uint32Array(pairs.data.buffer, pairs.data.byteOffset, pairs.data.length);
    const dest = new Uint32Array(cov.buffer);
    for (let row = 0; row < rows; row++) {
      const line = wrap(top + row, GH) * GW;
      let column = wrap(left, GW);
      for (let col = 0; col < cols; col++) {
        const at = pairOffset(pairs, column, line + column);
        dest[row * cols + col] = source[at];
        mat[row * cols + col] = pairs.data[at + pairs.width];
        if (++column === GW) column = 0;
      }
    }
    return { left, top, cols, rows, cov, mat };
  }
  for (let row = 0; row < rows; row++) {
    const line = wrap(top + row, GH) * GW;
    for (let col = 0; col < cols;) {
      const start = wrap(left + col, GW), n = Math.min(GW - start, cols - col);
      cov.set(lattice.cov.subarray(line + start, line + start + n), row * cols + col);
      mat.set(lattice.mat.subarray(line + start, line + start + n), row * cols + col);
      col += n;
    }
  }
  return { left, top, cols, rows, cov, mat };
}

/** Neighbouring patches share native material samples on both sides. */
export function createEdgeMaterialReader(materialAt: (x: number, y: number) => number) {
  const materials = new Map<string, Int16Array>();
  return async (cells: Int16Array, left: number, top: number,
    width: number, height: number, current: () => boolean,
    batch?: (data: Int16Array, x: number, y: number) => boolean) => {
    const block = EDGE_DECAL_HALO, right = left + width, bottom = top + height;
    const checkpoint = createGenerationCheckpoint();
    for (let y = Math.floor(top / block) * block; y < bottom; y += block) {
      for (let x = Math.floor(left / block) * block; x < right; x += block) {
        if (!current()) return;
        const key = x + ',' + y;
        let data = materials.get(key);
        if (!data) {
          data = new Int16Array(block * block);
          if (!batch?.(data, x, y)) {
            for (let row = 0; row < block; row++)
              for (let col = 0; col < block; col++)
                data[row * block + col] = materialAt(x + col, y + row);
          }
          materials.set(key, data);
          if (materials.size > 2048) materials.delete(materials.keys().next().value!);
        }
        const x0 = Math.max(left, x), x1 = Math.min(right, x + block);
        for (let row = Math.max(top, y); row < Math.min(bottom, y + block); row++) {
          const start = (row - y) * block + x0 - x;
          cells.set(data.subarray(start, start + x1 - x0), (row - top) * width + x0 - left);
        }
        const pause = checkpoint();
        if (pause) await pause;
      }
    }
  };
}
