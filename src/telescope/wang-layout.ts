/** Copy only visible RGB spans. The first and last herringbone tiles
 * can straddle a boundary, and a repeating region's stride can be wider
 * than its 1024-pixel drawing window. */
export function copyWangTile(
  out: Uint8Array, stride: number, width: number, height: number,
  x: number, y: number, pixels: Uint8Array, tileWidth: number, tileHeight: number,
) {
  const first = Math.max(0, -x), end = Math.min(tileHeight, height - y);
  const bytes = 3 * (Math.min(tileWidth, width - x) - first);
  if (bytes <= 0) return;
  for (let row = Math.max(0, -y); row < end; row++) {
    const offset = 3 * (row * tileWidth + first);
    out.set(pixels.subarray(offset, offset + bytes), (row + y) * stride + 3 * (x + first));
  }
}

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

/** The Mines enemy callback receives is_open_path when one edge of its
 * marker touches the component reachable from the entrance. Use the
 * final Wang image after the temporary entrance blockers have been
 * removed and the path cleared. Scene rectangles are still barriers.
 * The four padding rows cannot join otherwise disconnected paths. */
export function minePathContacts({ buffer, width, height, pathStart, pixelSceneRooms }: {
  buffer: Uint8Array; width: number; height: number; pathStart: Opening | null;
  pixelSceneRooms: { startX: number; startY: number; endX: number; endY: number }[];
}) {
  if (!pathStart || height <= 4) return;
  const x = middle(pathStart);
  if (x < 0 || x >= width) return;
  const first = 4 * width, count = width * height;
  const contacts = new Uint8Array(count);
  // Mark the rooms as visited during the flood only. Do not mutate the
  // actual pixels, which the artwork and placement scans still need.
  function markRooms(value: number) {
    for (const r of pixelSceneRooms)
      for (let y = r.startY; y <= r.endY; y++)
        contacts.fill(value, y * width + r.startX, y * width + r.endX + 1);
  }
  markRooms(1);
  const queue = new Int32Array(count);
  let tail = 1;
  queue[0] = first + x;
  contacts[first + x] = 1;
  function visit(index: number) {
    if (contacts[index]) return;
    contacts[index] = 1;
    const i = index * 3;
    const rgb = (buffer[i] << 16) | (buffer[i + 1] << 8) | buffer[i + 2];
    if (rgb === 0 || rgb === 0xc0ffee) queue[tail++] = index;
  }
  for (let head = 0; head < tail; head++) {
    const i = queue[head], column = i % width;
    if (i >= first + width) visit(i - width);
    if (i + width < count) visit(i + width);
    if (column > 0) visit(i - 1);
    if (column + 1 < width) visit(i + 1);
  }
  markRooms(0);
  return contacts;
}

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
