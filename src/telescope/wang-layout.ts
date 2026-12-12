/** Telescope's layout buffers have four leading RGB rows outside the map.
 * Only unclaimed chunks need writes: the intermediate RGBA canvas of the
 * original viewer does not appear in any layer returned to Noitamap. */
export function maskUnclaimedChunks(
  pixels: Uint8Array, stride: number, [left, top, right, bottom]: number[], claimed: Set<string>,
) {
  if (claimed.size === (right - left + 1) * (bottom - top + 1)) return;
  let y = 4;
  for (let cy = top; cy <= bottom; cy++) {
    const h = cy % 5 === 4 ? 52 : 51;
    let x = 0;
    for (let cx = left; cx <= right; cx++) {
      const w = cx % 5 === 4 ? 52 : 51;
      if (!claimed.has(`${cx},${cy}`)) {
        const end = (y + h) * stride + x;
        for (let i = y * stride + x; i < end; i += stride)
          pixels.fill(0, 3 * i, 3 * (i + w));
      }
      x += w;
    }
    y += h;
  }
}

type Opening = { x: number; len: number };
const middle = (opening: Opening) => opening.x + Math.trunc(opening.len / 2);

/** Breadth-first search in the original tie-break order. Failed components
 * have no exit and never need re-scanning for another open starting point.
 * A forced start may be solid, but in that case it is the only start. */
export function traceWangPath(
  pixels: Uint8Array, width: number, height: number, starts: Opening[], exits: Opening[],
) {
  const first = width * 4, size = width * height, bottom = size - width;
  // Zero marks unvisited cells: every possible parent lies below the padding.
  const parents = new Int32Array(size);
  const queue = new Int32Array(size);
  const preferred = bottom + middle(exits[0]);
  let tail = 0;
  function visit(index: number, parent: number) {
    if (parents[index]) return;
    const off = index * 3;
    const color = (pixels[off] << 16) | (pixels[off + 1] << 8) | pixels[off + 2];
    if (color !== 0 && color !== 0xc0ffee) return;
    parents[index] = parent;
    queue[tail++] = index;
  }
  for (const start of starts) {
    const x = middle(start);
    if (x < 0 || x >= width || parents[first + x]) continue;
    parents[first + x] = -1;
    queue[0] = first + x;
    tail = 1;
    for (let head = 0; head < tail && !parents[preferred]; ++head) {
      const at = queue[head], col = at % width;
      if (at < bottom) visit(at + width, at);
      if (col) visit(at - 1, at);
      if (col < width - 1) visit(at + 1, at);
      if (at >= first + width) visit(at - width, at);
    }
    // The leftmost reachable exit wins, not necessarily the shortest route.
    for (const exit of exits) {
      const end = bottom + middle(exit);
      if (!parents[end]) continue;
      const path: { x: number; y: number }[] = [];
      for (let i = end; i >= first; i = parents[i])
        path.push({ x: i % width, y: Math.floor(i / width) });
      return path.reverse();
    }
  }
  return null;
}
