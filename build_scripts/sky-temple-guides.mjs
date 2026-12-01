import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import sharp from 'sharp';

// These four static Wang biomes occupy the open sky. The Watchtower is a
// surface landmark and follows the existing terrain/sky boundary.
const templates = { barren: 0xff00fb, boss: 0xff00fc, darkness: 0xff00fd, potion_mimics: 0xff00fe };
const staticBiomes = { ...templates, watchtower: 0xb70000 };
const stems = { regular: 'biome_map', nightmare: 'biome_map_nightmare', 'ng-plus': 'biome_map_newgame_plus' };
const chunk = 512, step = 16, wang = 10;
let art;
async function templateArt() {
  const zip = await JSZip.loadAsync(await readFile(new URL('../public/data.zip', import.meta.url)));
  const result = {};
  for (const name of Object.keys(staticBiomes)) {
    const read = async suffix => {
      const file = zip.file('data/biome_impl/static_tile/temples-assets/' + name + '_' + suffix + '.png');
      if (!file) throw new Error('Missing temple ' + name + '_' + suffix);
      return sharp(await file.async('nodebuffer')).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    };
    const fg = await read('fg'), bg = await read('bg');
    if (fg.info.width !== bg.info.width || bg.info.height < fg.info.height) throw new Error('Mismatched sky temple images: ' + name);
    const { width, height } = fg.info;
    const bgOffset = (bg.info.height - height) * width;
    const covered = Uint8Array.from({length: width * height}, (_, i) =>
      +(fg.data.readUIntBE(i * 3, 3) !== 0 || bg.data[(bgOffset + i) * 3] >= 128));
    result[name] = { width, height, covered, bg };
  }
  return result;
}

// Actual black in BOTH captures is required for a new witness. A colored
// hint sprite, decoration, or wall inside an otherwise empty Wang cell is
// retained. Decode only the mip tiles touched by the four temples.
async function blackSamples(entries, readTile, x, y, width, height) {
  const black = new Uint8Array(width * height).fill(1), seen = new Uint8Array(black.length);
  for (const { url, dziContent } of entries) {
    const d = JSON.parse(dziContent).Image;
    const left = +d.TopLeft.X, top = +d.TopLeft.Y, size = +d.TileSize, overlap = +d.Overlap;
    const lx = (x - left) / step, ly = (y - top) / step;
    const lo = Math.max(0, -lx), hi = Math.min(width, Math.ceil(+d.Size.Width / step) - lx);
    if (hi <= lo) continue;
    const level = Math.ceil(Math.log2(Math.max(+d.Size.Width, +d.Size.Height))) - Math.log2(step);
    for (let ty = Math.floor(ly / size); ty < Math.ceil((ly + height) / size); ty++) {
      for (let tx = Math.floor((lx + lo) / size); tx < Math.ceil((lx + hi) / size); tx++) {
        const x0 = Math.max(lo, tx * size - lx), y0 = Math.max(0, ty * size - ly);
        const x1 = Math.min(hi, (tx + 1) * size - lx), y1 = Math.min(height, (ty + 1) * size - ly);
        const data = await readTile(url.replace(/\.dzi$/, `_files/${level}/${tx}_${ty}.webp`));
        const rgb = await sharp(data).extract({ left: lx + x0 - tx * size + (tx ? overlap : 0),
          top: ly + y0 - ty * size + (ty ? overlap : 0), width: x1 - x0, height: y1 - y0 })
          .removeAlpha().toColourspace('srgb').raw().toBuffer();
        for (let j = y0, p = 0; j < y1; j++) for (let i = x0; i < x1; i++, p += 3) {
          seen[j * width + i] = 1;
          if (rgb.readUIntBE(p, 3)) black[j * width + i] = 0;
        }
      }
    }
  }
  if (seen.includes(0)) throw new Error('Incomplete temple capture coverage');
  return black;
}

// The Wang grid advances 51 cells per chunk and realigns every five chunks.
// Telescope's static tile foreground and backdrop use the same -5 visual
// offset. A sample crossing the authored silhouette is left to the captures.
const wangOrigin = cell => Math.floor(cell / 5) * 5 * chunk + (cell % 5) * 51 * wang - 5;

// The capture decides which side of a soft backdrop edge a world pixel
// actually landed on. If the backdrop texture never paints black, black in
// the edge ramp can be sky even in a Wang cell that generated a grass tuft.
// Solid backdrop interiors still require a connected opening.
export async function staticSkyOpenings(layout, biomes) {
  const images = await (art ??= templateArt());
  const { width: cols, height: rows } = layout.info;
  const placed = new Map();
  const textures = new Map();
  for (const [name, color] of Object.entries(staticBiomes)) {
    let cx = cols, cy = rows;
    for (let n = 0; n < cols * rows; n++) {
      if (layout.data.readUIntBE(n * 3, 3) !== color) continue;
      cx = Math.min(cx, n % cols);
      cy = Math.min(cy, Math.floor(n / cols));
    }
    if (cx === cols) continue;
    const texture = biomes.get(color)?.background_image;
    if (!texture) throw Error('Missing static backdrop for ' + name);
    if (!textures.has(texture)) {
      const url = new URL('../public/biome_bg/' + texture.split('/').pop(), import.meta.url);
      const pixels = await sharp(await readFile(url)).ensureAlpha().toColourspace('srgb').raw().toBuffer();
      let opaqueAndNonblack = true;
      for (let i = 0; i < pixels.length; i += 4)
        if (pixels[i + 3] !== 255 || !(pixels[i] | pixels[i + 1] | pixels[i + 2])) { opaqueAndNonblack = false; break; }
      textures.set(texture, opaqueAndNonblack);
    }
    const resolveRamp = textures.get(texture);
    const { width, height, bg } = images[name];
    const fgX = wangOrigin(cx), fgY = wangOrigin(cy);
    // Backdrop templates align at the bottom of the foreground template.
    const bgY = fgY - (bg.info.height - height) * wang;
    placed.set(color, (x, y) => {
      const u = Math.floor((x - fgX) / wang), v = Math.floor((y - fgY) / wang);
      if (u < 0 || u >= width || v < 0 || v >= height) return false;
      const bx = Math.floor((x - fgX + 0.5) / wang - 0.5);
      const by = Math.floor((y - bgY + 0.5) / wang - 0.5);
      const x0 = Math.max(0, bx), x1 = Math.min(width - 1, bx + 1);
      const y0 = Math.max(0, by), y1 = Math.min(bg.info.height - 1, by + 1);
      const a = bg.data[3 * (y0 * width + x0)], b = bg.data[3 * (y0 * width + x1)];
      const c = bg.data[3 * (y1 * width + x0)], d = bg.data[3 * (y1 * width + x1)];
      return resolveRamp ? Math.min(a, b, c, d) < 255 : Math.max(a, b, c, d) < 128;
    });
  }
  return placed;
}
function sourceClass(art, x, y) {
  const x0 = Math.max(0, Math.floor(x / wang)), x1 = Math.min(art.width - 1, Math.floor((x + step - 1) / wang));
  const y0 = Math.max(0, Math.floor(y / wang)), y1 = Math.min(art.height - 1, Math.floor((y + step - 1) / wang));
  if (x0 > x1 || y0 > y1) return 0;
  const first = art.covered[y0 * art.width + x0];
  for (let v = y0; v <= y1; v++) for (let u = x0; u <= x1; u++)
    if (art.covered[v * art.width + u] !== first) return 0;
  return first ? 2 : 1;
}

export async function appendTempleGuides(data, mode, mod, populated, empty, readTile) {
  // Skip an older appended section when rebuilding just the authored masks.
  const field = data.readInt32LE(16) * data.readInt32LE(20) / 8;
  const base = Buffer.from(data.subarray(0, 24 + 2 * field));
  base.write('SKY3');
  const left = base.readInt32LE(4), right = left + base.readInt32LE(16) * step;
  const map = await sharp(resolve(mod, 'data/biome_impl', stems[mode] + '.png'))
    .removeAlpha().toColourspace('srgb').raw().toBuffer({resolveWithObject: true});
  const cols = map.info.width, period = cols * chunk, records = [];
  const images = await (art ??= templateArt());
  for (const [name, color] of Object.entries(templates)) {
    const cells = [];
    for (let i = 0; i < cols * map.info.height; i++)
      if (map.data.readUIntBE(i * 3, 3) === color) cells.push([i % cols, Math.floor(i / cols)]);
    if (!cells.length) continue;
    const cx = Math.min(...cells.map(p => p[0])), cy = Math.min(...cells.map(p => p[1]));
    const cw = Math.max(...cells.map(p => p[0])) + 1 - cx, ch = Math.max(...cells.map(p => p[1])) + 1 - cy;
    if (cw * ch !== cells.length) throw new Error('Nonrectangular captured temple: ' + name);
    const x0 = (cx - cols / 2) * chunk, y = (cy - 14) * chunk;
    const width = cw * chunk / step, height = ch * chunk / step;
    const dx = cx * chunk - wangOrigin(cx), dy = cy * chunk - wangOrigin(cy);
    for (let pw = Math.ceil((left - x0) / period); x0 + pw * period + width * step <= right; pw++) {
      const x = x0 + pw * period;
      const actual = await blackSamples(empty, readTile, x, y, width, height);
      const reference = await blackSamples(populated, readTile, x, y, width, height);
      // 0 = let the native capture decide. 1 = source and captures agree on
      // open sky. 2 = solid authored Wang geometry or a masked room wall.
      const record = Buffer.alloc(13 + actual.length);
      record.writeInt32LE(x, 0); record.writeInt32LE(y, 4);
      record.writeUInt16LE(width, 8); record.writeUInt16LE(height, 10);
      record[12] = color & 255;
      for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
        const n = j * width + i, cls = sourceClass(images[name], i * step + dx, j * step + dy);
        record[13 + n] = cls === 2 ? 2 : cls * actual[n] * reference[n];
      }
      records.push(record);
    }
  }
  return Buffer.concat([base, ...records]);
}
