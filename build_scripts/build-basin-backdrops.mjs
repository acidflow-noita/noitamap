// Rebuild from the original December 15 Regular captures. They contain the
// stationary portal sprites and wet variants absent from the neutral DZI.
// Usage: node build_scripts/build-basin-backdrops.mjs <root>  (root/middle/17/32_64.webp, etc.)
import { join } from 'node:path';
import sharp from 'sharp';

const root = process.argv[2];
if (!root) throw new Error('Expected the local Regular capture root');
const png = key => 'lib/noita-telescope-vm/data/pixel_scenes/' + key + '.png';
async function pixels(file, w, h) {
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== w || info.height !== h) throw new Error('Unexpected dimensions in ' + file);
  return (x, y) => data.readUInt32BE((y * w + x) * 4);
}
const tile = (world, x, y) => pixels(join(root, world, '17', x + '_' + y + '.webp'), 516, 516);
if ((await tile('middle', 32, 64))(266, 27) === (await tile('middle', 33, 64))(266, 27))
  throw new Error('Expected the original Regular capture with distinct dry and blood basins');
// One clean example per variant from static-sources.json. Include only the
// aperture. All six rooms share the walls, the lower cup and the altar.
const samples = [['middle',32,64], ['middle',33,64], ['middle',36,64],
  ['middle',35,71], ['right',35,71], ['right',36,74]];
const tops = [63, 66, 70, 73, 77, 81];
const width = 367, head = 19 * tops.length, height = head + 95 * samples.length + 1;
const rgba = Buffer.alloc(width * height * 4);
const aperture = await pixels(png('temple/altar_top_blood'), 512, 300);
const wet = (x, y) => aperture(x, y) >>> 8 === 0x830000;
// A settled basin can have droplets above its stamp in the capture.
// Clear the splash zone with a dry neighbor at the same depth. This
// retains the biome pattern, which changes between mountains.
for (const [i, row] of tops.entries()) {
  const dry = await tile('middle', 34, row);
  for (let y = 21; y < 40; y++) for (let x = 73; x < 440; x++)
    rgba.writeUInt32BE(dry(x + 2, 474 + y), 4 * ((i * 19 + y - 21) * width + x - 73));
}
for (const [i, [world, col, row]] of samples.entries()) {
  const [above, below] = await Promise.all([tile(world, col, row - 1), tile(world, col, row)]);
  for (let y = 25; y < 120; y++) {
    let l = 73, r = 439;
    while (l <= r && !wet(l, y)) l++;
    while (r >= l && !wet(r, y)) r--;
    if (l > r) throw new Error('Missing basin row ' + y);
    // The spawn marker inside the fluid is permeable. Preserve the authored
    // partial row, using the first complete row for its liquid color because
    // the baked top contains individual moving drops.
    if (i === 0 && y < 40) continue;
    for (let x = l; x <= r; x++) {
      const value = y < 40 ? above(x + 2, 474 + Math.max(26, y)) : below(x + 2, y - 38);
      rgba.writeUInt32BE(value, 4 * ((head + 95 * i + y - 25) * width + x - 73));
    }
  }
}
// The Regular cube chamber captured a skull before it sank. Only repair
// its two stained texels when the marker is surrounded by authored blood
// and the samples above and below agree. No screen-color classification.
const chamber = await pixels(png('excavationsite/cube_chamber'), 512, 512);
const blood = await tile('middle', 26, 66);
for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
  if ((chamber(194 + dx, 355 + dy) >>> 8) !== (dx || dy ? 0x830000 : 0x55af8c))
    throw new Error('Chamber stamp changed');
}
for (let x = 0; x < 2; x++) {
  const sample = blood(195 + x, 356);
  if (sample !== blood(195 + x, 358)) throw new Error('Uncertain blood sample');
  rgba.writeUInt32BE(sample, 4 * (width * (height - 1) + x));
}
await sharp(rgba, { raw: { width, height, channels: 4 } }).webp({ lossless: true, effort: 5 })
  .toFile('src/liquids/assets/basin-backdrops.webp');
