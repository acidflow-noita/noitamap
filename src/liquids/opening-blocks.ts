import type { MaskBounds } from './mask-index';

const BLOCK = 256;
const CELLS = BLOCK * BLOCK;
export const MAX_OPENING_BLOCKS = 64;
type Masks = Map<string, Uint8Array | null>;
type Materials = Map<string, Uint16Array>;

// The first pan needs the original 256px blocks, including the part outside
// the settlement rectangle. Storing the final wet image alone loses these.
function* keys(b: MaskBounds) {
  for (let y = Math.floor(b.y / BLOCK) * BLOCK; y < b.y + b.height; y += BLOCK)
    for (let x = Math.floor(b.x / BLOCK) * BLOCK; x < b.x + b.width; x += BLOCK) yield x + ',' + y;
}

// Ten material bits, one independent wet bit for authored cells, and
// one to 32 repetitions. Skip incomplete windows and high-entropy grids.
export function packOpeningBlocks(bounds: MaskBounds, tiles: Masks, codes: Materials) {
  const runs = new Uint16Array(Math.min(codes.size, MAX_OPENING_BLOCKS) * (CELLS / 8));
  let n = 0, blocks = 0;
  for (const key of keys(bounds)) {
    const data = codes.get(key), mask = tiles.get(key);
    if (++blocks > MAX_OPENING_BLOCKS || !data || data.length !== CELLS ||
        mask === undefined || (mask && mask.length !== CELLS)) return;
    if (n === runs.length) return;
    let last = -1, count = 0;
    for (let i = 0; i < CELLS; i++) {
      if (data[i] > 1023) return;
      const value = data[i] | (mask && mask[i] ? 1024 : 0);
      if (value === last && count < 32) { count++; continue; }
      if (count) runs[n++] = last | ((count - 1) << 11);
      if (n === runs.length) return;
      last = value; count = 1;
    }
    runs[n++] = last | ((count - 1) << 11);
  }
  return runs.subarray(0, n);
}

export function unpackOpeningBlocks(bounds: MaskBounds, runs: Uint16Array) {
  const tiles: Masks = new Map(), codes: Materials = new Map();
  let n = 0;
  for (const key of keys(bounds)) {
    if (codes.size >= MAX_OPENING_BLOCKS || n >= runs.length) return;
    const data = new Uint16Array(CELLS);
    let mask: Uint8Array | null = null;
    for (let i = 0; i < CELLS;) {
      if (n >= runs.length) return;
      const run = runs[n++], end = i + (run >> 11) + 1;
      if (end > CELLS) return;
      data.fill(run & 1023, i, end);
      if (run & 1024) (mask ??= new Uint8Array(CELLS)).fill(255, i, end);
      i = end;
    }
    tiles.set(key, mask); codes.set(key, data);
  }
  if (codes.size && n === runs.length) return { tiles, codes };
}
