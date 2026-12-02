import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import { painterFromArchive } from '../src/sky/art.ts';
import { paintSkyOverview, skyOverviewRect } from '../src/sky/overview.ts';
import { startingSky } from '../src/sky/start-state.ts';

export async function bakeRegularSkyOverview(seed, startedAt) {
  const assets = new URL('../src/sky/', import.meta.url);
  const [art, capture] = await Promise.all(['sky-art.bin', 'regular-sky-overview.bin'].map(name => readFile(new URL(name, assets))));
  const paint = await painterFromArchive(Uint8Array.from(art).buffer, startingSky(seed, 0, new Date(startedAt)));
  const rgba = paintSkyOverview(gunzipSync(capture), paint);
  const { width, height } = skyOverviewRect;
  return sharp(Buffer.from(rgba.buffer), { raw: { width, height, channels: 4 } }).removeAlpha().webp({ lossless: true }).toBuffer();
}
