// Pack the same capture pixels and sky coverage used by the detailed viewer.
// Run with node --import tsx and an optional existing capture tile cache.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import sharp from 'sharp';
import { SkyMatte } from '../src/sky/matte.ts';
import { skyOverviewRect as rect } from '../src/sky/overview.ts';

import { skyCaptureMaps } from '../src/sky/modes.ts';

const [cache, mode = 'regular'] = process.argv.slice(2);
if (!Object.hasOwn(skyCaptureMaps, mode)) throw Error('Unknown sky mode: ' + mode);
const assets = new URL('../src/sky/', import.meta.url);
const matte = new SkyMatte(Uint8Array.from(gunzipSync(await readFile(new URL(mode + '-matte.bin', assets)))).buffer,
  () => { throw Error('The overview must only use the coarse matte'); });
const alpha = await matte.raster(rect);
if (!alpha) throw Error('Empty sky overview for ' + mode);
const definitions = JSON.parse(await readFile(new URL('../src/data/tilesources.json', import.meta.url), 'utf8'));
const packed = Buffer.alloc(rect.width * rect.height * 4);
for (const { url, dziContent } of definitions[skyCaptureMaps[mode]]) {
  const { Size, TopLeft, TileSize, Overlap } = JSON.parse(dziContent).Image;
  const width = +Size.Width / rect.step, left = (+TopLeft.X - rect.x) / rect.step;
  const level = Math.ceil(Math.log2(Math.max(+Size.Width, +Size.Height))) - Math.log2(rect.step);
  if (+TopLeft.Y !== rect.y || !Number.isInteger(left) || !Number.isInteger(width)) throw Error('Capture geometry changed');
  for (let tx = 0; tx * TileSize < width; tx++) for (let ty = 0; ty * TileSize < rect.height; ty++) {
    const tileUrl = new URL(url.replace(/\.dzi$/, '_files/') + level + '/' + tx + '_' + ty + '.webp');
    let bytes = cache && await readFile(join(cache, tileUrl.hostname, tileUrl.pathname)).catch(() => null);
    if (!bytes) {
      const response = await fetch(tileUrl, { headers: { Origin: 'https://dynamic-map.noitamap.com', Referer: 'https://dynamic-map.noitamap.com/' }, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw Error('Cannot read ' + tileUrl);
      bytes = Buffer.from(await response.arrayBuffer());
    }
    const x = tx * TileSize, y = ty * TileSize;
    const w = Math.min(+TileSize, width - x), h = Math.min(+TileSize, rect.height - y);
    const rgb = await sharp(bytes).extract({ left: tx ? +Overlap : 0, top: ty ? +Overlap : 0, width: w, height: h })
      .toColourspace('srgb').removeAlpha().raw().toBuffer();
    for (let row = 0; row < h; row++) for (let col = 0; col < w; col++) {
      const i = (y + row) * rect.width + left + x + col, src = 3 * (row * w + col);
      packed[i * 4] = rgb[src];
      packed[i * 4 + 1] = rgb[src + 1];
      packed[i * 4 + 2] = rgb[src + 2];
      packed[i * 4 + 3] = alpha[i];
    }
  }
}
await writeFile(new URL(mode + '-sky-overview.bin', assets), gzipSync(packed, { level: 9 }));
