// The first 96 digests cover every overview level through level 13 on
// the normal three-world Daily. The manifest carries at most 3 KiB per world.
export const overviewHashCount = 96;
export interface BakedIndexExtras {
  overview?: { data: string; sha256: string };
  gzip?: true;
}

/** Digests are in Deep Zoom order, smallest level first, then row and column.
 * All coordinates refer to encoded WebP files, including their overlap. */
export function bakedTileLayout(width: number, height: number, tileSize: number) {
  const levels: { columns: number; rows: number; offset: number }[] = [];
  let count = 0;
  for (let level = 0, max = Math.ceil(Math.log2(Math.max(width, height))); level <= max; level++) {
    const scale = tileSize * 2 ** (max - level);
    const columns = Math.ceil(width / scale), rows = Math.ceil(height / scale);
    levels.push({ columns, rows, offset: count });
    count += columns * rows;
  }
  return { levels, count };
}

export function tileDigest(bytes: Uint8Array, levels: ReturnType<typeof bakedTileLayout>['levels'],
  level: number, x: number, y: number): string | undefined {
  const grid = levels[level];
  if (!grid || x < 0 || y < 0 || x >= grid.columns || y >= grid.rows) return;
  const offset = 32 * (grid.offset + y * grid.columns + x);
  if (offset + 32 > bytes.length) return;
  return hexDigest(bytes.subarray(offset, offset + 32));
}
const hex = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
export function hexDigest(bytes: Uint8Array): string {
  let result = '';
  for (const byte of bytes) result += hex[byte];
  return result;
}
