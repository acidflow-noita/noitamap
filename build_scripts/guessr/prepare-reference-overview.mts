/** Run with node --import tsx after changing the public reference capture.
 * Accept only the six public level-11 tiles. No puzzle data or service calls. */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import { SkyMatte } from '../../src/sky/matte.ts';
import { painterFromArchive } from '../../src/sky/art.ts';
import { startingSky } from '../../src/sky/start-state.ts';
import { fillReferenceSky, referencePainter } from '../../src/guessr/reference-pixels.ts';

const root = process.argv[2] || 'task/guessr/site/captured/map_files/11';
const width = 568, height = 1152, step = 64;
const pixels = new Uint8ClampedArray(width * height * 4);
for (let y = 0; y < 3; y++) for (let x = 0; x < 2; x++) {
  const w = Math.min(512, width - x * 512), h = Math.min(512, height - y * 512);
  const { data, info } = await sharp(join(root, `${x}_${y}.webp`))
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== w + 2 || info.height !== h + (y === 1 ? 4 : 2) || info.channels !== 4)
    throw Error('Unexpected reference tile dimensions');
  for (let row = 0; row < h; row++) {
    const start = ((row + (y ? 2 : 0)) * info.width + (x ? 2 : 0)) * 4;
    pixels.set(data.subarray(start, start + w * 4), ((y * 512 + row) * width + x * 512) * 4);
  }
}
async function asset(name: string, compressed = true) {
  const bytes = await readFile(new URL(`../../src/sky/${name}.bin`, import.meta.url));
  return Uint8Array.from(compressed ? gunzipSync(bytes) : bytes).buffer;
}
// Match the regular dynamic-map background's opening. No private game
// state or per-round seed is required for the lighting on a Guessr board.
const opening = startingSky(78633191, 0, new Date('2025-01-25T12:00:00Z'));
await writeFile(new URL('../../src/guessr/reference-opening.json', import.meta.url), JSON.stringify(opening, null, 2) + '\n');
const paint = referencePainter(
  new SkyMatte(await asset('regular-matte'), () => asset('regular-matte-fine')),
  await painterFromArchive(await asset('sky-art', false), opening),
);
const sky = (scale: number) => paint({ x: -17920, y: -31744, width: 36352 / scale, height: 32256 / scale, step: scale });
fillReferenceSky(pixels, (await sky(step))!);
const image = await sharp(pixels, { raw: { width, height, channels: 4 } })
  .removeAlpha().webp({ lossless: true, effort: 6 }).toBuffer();
await writeFile(new URL('../../src/guessr/reference-overview.webp', import.meta.url), image);

// The three opening scales contain only the masked sky. Daily terrain comes from its own capture.
for (const scale of [64, 32, 16]) {
  const raw = { width: 36352 / scale, height: 32256 / scale, channels: 4 as const };
  const layer = await sharp((await sky(scale))!, { raw }).webp({ lossless: true }).toBuffer();
  await writeFile(new URL(`../../src/guessr/reference-sky-${scale}.webp`, import.meta.url), layer);
}
