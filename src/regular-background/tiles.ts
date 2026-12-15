/** The three Regular captures share a 512-pixel column at each join.
 * Their tile grids run from the top of Heaven to the bottom of Hell. */
export const worldColumns = 70;
export const worldRows = 48;
export const gridWidth = 3 * worldColumns;
export const chunk = 512;
export const nativeLevel = 17;
export const overlap = 2;
export const firstLevel = nativeLevel - Math.log2(chunk);
const black = new Uint32Array(Uint8Array.of(0, 0, 0, 255).buffer)[0];

export function regularCaptureColumn(definition: { dziContent: string }) {
  const image = JSON.parse(definition.dziContent).Image;
  const column = Number(image.TopLeft.X) / chunk + 1.5 * worldColumns;
  if (![0, worldColumns, 2 * worldColumns].includes(column) ||
      Number(image.TopLeft.Y) !== -31744 || Number(image.TileSize) !== chunk ||
      Number(image.Overlap) !== overlap || Number(image.Size.Height) !== 3 * worldRows * chunk ||
      Number(image.Size.Width) !== (worldColumns + Number(column < 2 * worldColumns)) * chunk)
    throw Error('Unrecognized Regular capture bounds');
  return column;
}

export interface BackdropCell {
  tile: number;
  left: number;
  top: number;
}

export type CaptureTile = {
  level: number;
  x: number;
  y: number;
  column: number;
};

// Matching DZI variants, including the overlap on adjacent tiles. Temple
// coordinates are local to each of the three 70-column captures.
export const hellTemples = [
  { x: 30, y: 99, w: 3, h: 3 },
  { x: 39, y: 100, w: 3, h: 2 },
] as const;

export function includesTemple({ level, x, y }: Pick<CaptureTile, 'level' | 'x' | 'y'>) {
  const scale = 2 ** (level - firstLevel);
  return hellTemples.some(t =>
    x * chunk - overlap < (t.x + t.w) * scale && (x + 1) * chunk + overlap > t.x * scale &&
    y * chunk - overlap < (t.y + t.h) * scale && (y + 1) * chunk + overlap > t.y * scale);
}

/** The grid contains one-based references into lossless, already reduced
 * cell images. Include neighboring artwork inside the DZI gutters. */
export function backdropCells(grid: string, tile: CaptureTile, width: number, height: number) {
  const size = 2 ** (tile.level - firstLevel);
  const x = tile.column * size + Math.max(0, tile.x * chunk - overlap);
  const y = Math.max(0, tile.y * chunk - overlap);
  const cells: BackdropCell[] = [];
  const right = Math.min(gridWidth, Math.ceil((x + width) / size));
  const bottom = Math.min(worldRows * 3, Math.ceil((y + height) / size));
  for (let cy = Math.max(worldRows, Math.floor(y / size)); cy < bottom; cy++) {
    // Hell has its own entries for fixed structures in each parallel world.
    const row = (cy - worldRows) * gridWidth;
    for (let cx = Math.floor(x / size); cx < right; cx++) {
      const id = grid.charCodeAt(row + cx);
      if (!id) continue;
      cells.push({ tile: id - 1, left: cx * size - x, top: cy * size - y });
    }
  }
  return cells;
}

/** Stamp only opaque black capture placeholders in eligible cells. The same
 * cells also contain authored pixels, including 40 rows of temple roof. */
export function stampBackdrop(pixels: Uint32Array, width: number, cell: BackdropCell,
  art: Uint32Array, size: number, reduced = false) {
  const x0 = Math.max(0, cell.left), x1 = Math.min(width, cell.left + size);
  const y1 = Math.min(pixels.length / width, cell.top + size);
  for (let y = Math.max(0, cell.top); y < y1; y++) {
    let src = (y - cell.top) * size + x0 - cell.left;
    const end = y * width + x1;
    for (let at = y * width + x0; at < end; at++, src++) {
      if (reduced || pixels[at] === black) pixels[at] = art[src];
    }
  }
}
