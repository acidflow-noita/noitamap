export type WriteMaterialRow = (x: number, y: number, output: Int16Array, offset: number, length: number) => void;

/** Bounded lazy material cache shared by color rendering and its edge-neighbor
 * pass. A material resolved for a leaf must not be resolved a second time just
 * to decide edge stamps. Keys are absolute world pixels, including negatives. */
export function cacheMaterialAt(
  sample: (x: number, y: number) => number,
  maxBlocks = 64,
) {
  const size = 128,
    empty = -32768;
  const blocks = new Map<string, Int16Array>();
  const stats = { resolved: 0, reused: 0 };
  let lastX = NaN,
    lastY = NaN,
    lastBlock: Int16Array | undefined;
  function blockAt(bx: number, by: number) {
    if (lastBlock && lastX === bx && lastY === by) return lastBlock;
    const key = `${bx},${by}`;
    let block = blocks.get(key);
    if (!block) {
      block = new Int16Array(size * size).fill(empty);
      blocks.set(key, block);
      if (blocks.size > maxBlocks) blocks.delete(blocks.keys().next().value!);
    }
    lastX = bx;
    lastY = by;
    lastBlock = block;
    return block;
  }
  const materialAt = (x: number, y: number) => {
    const bx = Math.floor(x / size), by = Math.floor(y / size);
    const block = blockAt(bx, by);
    const i = (y - by * size) * size + x - bx * size;
    if (block[i] !== empty) {
      stats.reused++;
      return block[i];
    }
    stats.resolved++;
    return (block[i] = sample(x, y));
  };
  // The edge pass reads whole rows. Resolve block coordinates once per span.
  function writeRow(x: number, y: number, output: Int16Array, offset: number, length: number) {
    const end = x + length;
    const by = Math.floor(y / size);
    const row = (y - by * size) * size;
    let resolved = 0;
    while (x < end) {
      const bx = Math.floor(x / size);
      const block = blockAt(bx, by);
      const next = Math.min(end, (bx + 1) * size);
      let i = row + x - bx * size;
      for (; x < next; x++, i++) {
        let value = block[i];
        if (value === empty) {
          value = block[i] = sample(x, y);
          resolved++;
        }
        output[offset++] = value;
      }
    }
    stats.resolved += resolved;
    stats.reused += length - resolved;
  }
  return { materialAt, writeRow, stats };
}
