// Regenerate together with the three Regular capture overviews.
// node --import tsx build_scripts/regular-temple-overview.mjs
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { regularBackdrop } from './regular-background.ts';
import { reduce2 } from './terrain-pyramid.mjs';
import { chunk, gridWidth, hellTemples, worldColumns, worldRows } from '../src/regular-background/tiles.ts';

// Same per-cell reduction and placement as paintRegularPyramid. Each row
// contains both temple rectangles for the left, middle and right captures.
// From top to bottom the four levels use 2, 4, 8 and 16 pixels per chunk.
export function templeOverview({ cells, temples }) {
  const width = 3 * 6 * 16, height = 3 * (2 + 4 + 8 + 16);
  const data = Buffer.alloc(width * height * 4);
  let stone = temples.cells.slice(cells.length);
  for (let size = chunk; size > 2;) {
    stone = stone.map(cell => reduce2(cell, size, size).data);
    size /= 2;
    if (size > 16) continue;
    for (let world = 0; world < 3; world++) for (const [i, temple] of hellTemples.entries()) {
      const left = (world * 6 + i * 3) * size, top = (size - 2) * 3;
      for (let y = 0; y < temple.h; y++) for (let x = 0; x < temple.w; x++) {
        const index = (temple.y + y - worldRows) * gridWidth + world * worldColumns + temple.x + x;
        const cell = stone[temples.grid[index] - 1 - cells.length];
        if (!cell) throw Error('Unexpected temple footprint');
        for (let row = 0; row < size; row++) {
          const offset = ((top + y * size + row) * width + left + x * size) * 4;
          cell.copy(data, offset, row * size * 4, (row + 1) * size * 4);
        }
      }
    }
  }
  return { data, width, height };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = resolve(import.meta.dirname, '..');
  const { data, width, height } = templeOverview(await regularBackdrop(root));
  const bytes = await sharp(data, { raw: { width, height, channels: 4 } }).webp({ lossless: true, effort: 5 }).toBuffer();
  await writeFile(resolve(root, 'src/regular-background/overview/temples.webp'), bytes);
}
