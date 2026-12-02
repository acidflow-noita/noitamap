import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import { painterFromArchive } from '../src/sky/art.ts';
import { paintSkyOverview, skyOverviewRect } from '../src/sky/overview.ts';
import { startingSky } from '../src/sky/start-state.ts';

export async function bakeSkyOverview(seed, startedAt, mode, ngPlus) {
  const assets = new URL('../src/sky/', import.meta.url);
  const [art, capture] = await Promise.all(['sky-art.bin', mode + '-sky-overview.bin'].map(name => readFile(new URL(name, assets))));
  const paint = await painterFromArchive(Uint8Array.from(art).buffer, startingSky(seed, ngPlus, new Date(startedAt)), [], mode);
  const rgba = paintSkyOverview(gunzipSync(capture), paint);
  const { width, height } = skyOverviewRect;
  return sharp(Buffer.from(rgba.buffer), { raw: { width, height, channels: 4 } }).removeAlpha().webp({ lossless: true }).toBuffer();
}
