import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { atomicWrite, TILE } from './terrain-pyramid.mjs';
import { bakedTileLayout, overviewHashCount } from '../src/telescope/baked-tile-index.ts';

/** Keep the original index and its content identity for existing clients
 * and the publication verifier. Most overview requests never need that file. */
export async function writeTileDigests(dir, bytes, generatedAt) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const path = join(dir, 'tile-hashes-' + sha256 + '.bin');
  await atomicWrite(path, bytes);
  /** @type {{ version: 1; sha256: string; tileSize: number; generatedAt: string } & import('../src/telescope/baked-tile-index.ts').BakedIndexExtras} */
  const tileIndex = { version: 1, sha256, tileSize: TILE, generatedAt };
  if (bytes.length > 32 * overviewHashCount) {
    const prefix = bytes.subarray(0, 32 * overviewHashCount);
    tileIndex.overview = { data: prefix.toString('base64'), sha256: createHash('sha256').update(prefix).digest('hex') };
    const gzip = gzipSync(bytes, { level: 9 });
    if (gzip.length < bytes.length) {
      await atomicWrite(path + '.gz', gzip);
      tileIndex.gzip = true;
    }
  }
  return tileIndex;
}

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
  return { tileCount: count, tileIndex: await writeTileDigests(dir, bytes, generatedAt) };
}
