import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, TILE } from './terrain-pyramid.mjs';
import { bakedTileLayout } from '../src/telescope/baked-tile-index.ts';

/** Hash exactly the encoded bytes that will be published. A promoted archive
 * carries the same index. Indexing an existing bake never re-renders a pixel. */
export async function writeBakedTileIndex(dir, width, height, generatedAt) {
  const { levels, count } = bakedTileLayout(width, height, TILE);
  const bytes = Buffer.alloc(32 * count);
  for (const [level, grid] of levels.entries()) {
    for (let y = 0; y < grid.rows; y++) {
      await Promise.all(Array.from({ length: grid.columns }, async (_, x) => {
        const file = join(dir, 'map_files', String(level), `${x}_${y}.webp`);
        const image = await readFile(file);
        if (image.toString('ascii', 0, 4) !== 'RIFF' || image.toString('ascii', 8, 12) !== 'WEBP')
          throw Error('Invalid baked WebP: ' + file);
        const offset = 32 * (grid.offset + y * grid.columns + x);
        createHash('sha256').update(image).digest().copy(bytes, offset);
      }));
    }
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await atomicWrite(join(dir, 'tile-hashes-' + sha256 + '.bin'), bytes);
  return { tileCount: count, tileIndex: { version: 1, sha256, tileSize: TILE, generatedAt } };
}
