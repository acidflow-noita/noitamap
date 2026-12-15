import { coarseLevels, skyHeader } from './matte.ts';

// A 512 × 512 mixed chunk starts with 32 × 32 counts, each in [0,256].
// Four 2-bit tags per byte distinguish empty, full and partial samples.
// Only partial samples need an extra byte. Reconstruct the exact SKM2
// directory and all six overview levels before exposing them to the worker.
export function expandSkyCounts(input: ArrayBuffer, size: number): ArrayBuffer {
  const { offsets, count } = skyHeader(input);
  const directory = offsets.byteOffset + offsets.byteLength;
  const start = directory + count * 256;
  if (start > input.byteLength || size !== directory + count * coarseLevels)
    throw Error('Invalid sky count size');
  const source = new Uint8Array(input), output = new Uint8Array(size);
  output.set(source.subarray(0, directory));
  const grid = new Uint32Array(1024);
  let next = start, out = directory, tag = directory;
  for (let i = 0; i < count; i++) {
    for (let cell = 0; cell < 1024;) {
      const codes = source[tag++];
      for (let shift = 0; shift < 8; shift += 2) {
        const code = (codes >>> shift) & 3;
        const sum = code === 0 ? 0 : code === 1 ? 256 : source[next++];
        if (code === 3 || sum === undefined || (code === 2 && !sum)) throw Error('Invalid sky count');
        grid[cell++] = sum;
        output[out++] = sum > 128 ? sum - 1 : sum;
      }
    }
    // Sum original binary coverage in place. Averaging rounded opacity
    // instead would change some edge pixels by one at reduced zoom.
    for (let width = 32, area = 1024; width > 1; width >>= 1, area *= 4) {
      let dst = 0;
      for (let y = 0; y < width; y += 2) for (let x = 0; x < width; x += 2) {
        const p = y * width + x;
        const sum = grid[p] + grid[p + 1] + grid[p + width] + grid[p + width + 1];
        grid[dst++] = sum;
        output[out++] = Math.round(255 * sum / area);
      }
    }
  }
  if (next !== source.length) throw Error('Trailing sky counts');
  return output.buffer;
}
