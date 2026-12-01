// Rebuild the outdoor guide when replacing a captured world. Native capture
// pixels protect the foreground in the viewer. This guide establishes which
// side of that foreground is the sky, using the original *populated* worlds.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import sharp from 'sharp';

sharp.concurrency(1);

const root = fileURLToPath(new URL('../', import.meta.url));
const sources = JSON.parse(await readFile(resolve(root, 'src/data/tilesources.json'), 'utf8'));
const [cache, mod, ...flags] = process.argv.slice(2), refresh = flags.includes('--refresh');
if (!cache || !mod) throw new Error('Usage: node build_scripts/build-sky-masks.mjs <tile-cache> <noita_empty_world> [--refresh]');
const step = 16, minX = -53760, maxX = 53760, minY = -31744, maxY = 512;
const width = (maxX - minX) / step, height = (maxY - minY) / step;
const modes = { regular: 'regular-main-branch', nightmare: 'nightmare-main-branch', 'ng-plus': 'new-game-plus-main-branch' };

async function readTile(url) {
  const { hostname, pathname } = new URL(url), i = pathname.lastIndexOf('/');
  const directory = resolve(cache, hostname, pathname.slice(1, i)), path = resolve(directory, pathname.slice(i + 1));
  if (!refresh) try { return await readFile(path); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const data = Buffer.from(await res.arrayBuffer());
  if ((await sharp(data).metadata()).format !== 'webp') throw new Error('Expected a captured WebP: ' + url);
  await mkdir(directory, { recursive: true });
  await writeFile(path, data);
  return data;
}

async function assemble(entries) {
  const black = new Uint8Array(width * height).fill(1);
  const covered = new Uint8Array(width);
  for (const { url, dziContent } of entries) {
    const img = JSON.parse(dziContent).Image, left = Number(img.TopLeft.X), top = Number(img.TopLeft.Y);
    const tw = +img.TileSize, overlap = +img.Overlap, w = +img.Size.Width, h = +img.Size.Height;
    if (left % step || top !== minY || tw !== 512) throw new Error('Unexpected capture geometry: ' + url);
    const scaled = Math.ceil(w / step), level = Math.ceil(Math.log2(Math.max(w, h))) - Math.log2(step);
    const x0 = (left - minX) / step;
    covered.fill(1, x0, x0 + scaled);
    const jobs = [];
    for (let ty = 0; ty < Math.ceil(height / tw); ty++) for (let tx = 0; tx < Math.ceil(scaled / tw); tx++)
      jobs.push([tx, ty]);
    const run = async () => {
      while (jobs.length) {
        const [tx, ty] = jobs.pop();
        const path = url.replace(/\.dzi$/, `_files/${level}/${tx}_${ty}.webp`);
        const leftTrim = tx ? overlap : 0, topTrim = ty ? overlap : 0;
        const cw = Math.min(tw, scaled - tx * tw, width - x0 - tx * tw);
        const ch = Math.min(tw, height - ty * tw);
        const bytes = await readTile(path);
        const pixels = await sharp(bytes).extract({ left: leftTrim, top: topTrim, width: cw, height: ch })
          .removeAlpha().toColourspace('srgb').raw().toBuffer();
        for (let y = 0; y < ch; y++) {
          let dst = (ty * tw + y) * width + x0 + tx * tw;
          for (let x = 0, src = y * cw * 3; x < cw; x++, src += 3, dst++)
            if (pixels[src] || pixels[src + 1] || pixels[src + 2]) black[dst] = 0;
        }
      }
    };
    await Promise.all(Array.from({ length: 5 }, run));
  }
  if (covered.includes(0)) throw new Error('Incomplete horizontal coverage');
  return black;
}

function exterior(values) {
  const queue = new Int32Array(values.length);
  let head = 0, tail = 0;
  const visit = i => { if (values[i] === 1) { values[i] = 2; queue[tail++] = i; } };
  // Open sky in every physically separate interval between EDR walls. A
  // half-chunk of uninterrupted black above the surface excludes tiny dark
  // pockets in trees and floating structures from the flood seeds.
  for (const worldY of [-4096, -3072, -2048]) {
    const base = Math.floor((worldY - minY) / step) * width;
    for (let x = 0; x < width;) {
      if (!values[base + x]) { x++; continue; }
      const start = x;
      while (x < width && values[base + x]) x++;
      if ((x - start) * step >= 256) for (let u = start; u < x; u++) visit(base + u);
    }
  }
  while (head < tail) {
    const i = queue[head++], x = i % width;
    if (i >= width) visit(i - width);
    if (i + width < values.length) visit(i + width);
    if (x) visit(i - 1);
    if (x + 1 < width) visit(i + 1);
  }
  return tail;
}

async function captureClears(mode) {
  const stem = { regular: 'biome_map', nightmare: 'biome_map_nightmare', 'ng-plus': 'biome_map_newgame_plus' }[mode];
  const read = suffix => sharp(resolve(mod, 'data/biome_impl', stem + suffix + '.png'))
    .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const mask = await read(''), original = await read('_vanilla');
  const { width: cols, height: rows } = mask.info;
  if (cols !== (mode === 'regular' ? 70 : 64) || rows !== 48 || original.info.width !== cols ||
      original.info.height !== rows) throw new Error('Unexpected capture mod template: ' + stem);
  const removed = Uint8Array.from({ length: cols * rows }, (_, i) => {
    const k = i * 3;
    return +(mask.data.readUIntBE(k, 3) === 0 && original.data.readUIntBE(k, 3) !== 0);
  });
  // Match Noita's horizontal parallel worlds and extrapolated Heaven row.
  return (wx, wy) => {
    const col = ((Math.floor(wx / 512) + cols / 2) % cols + cols) % cols;
    const row = Math.max(0, Math.min(rows - 1, Math.floor(wy / 512) + 14));
    return removed[row * cols + col];
  };
}

for (const [mode, captured] of Object.entries(modes)) {
  const cells = await assemble(sources[captured]), cleared = await captureClears(mode);
  const outdoors = exterior(cells);
  if (outdoors < width * height / 8) throw new Error('Missing exterior sky for ' + mode);
  // A missing ruin or a moving actor in a retained biome is open to sky.
  // Only the mod's actual chunk replacements can turn underground into air.
  const fieldSize = Math.ceil(cells.length / 8), bits = Buffer.alloc(24 + fieldSize * 2);
  bits.write('SKY2', 0);
  for (const [i, value] of [minX, minY, step, width, height].entries()) bits.writeInt32LE(value, 4 + i * 4);
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === 2) bits[24 + (i >>> 3)] |= 1 << (i & 7);
    else if (cleared(minX + i % width * step, minY + Math.floor(i / width) * step))
      bits[24 + fieldSize + (i >>> 3)] |= 1 << (i & 7);
  }
  const archive = gzipSync(bits, { level: 9 });
  await writeFile(resolve(root, 'src/sky/sky-mask-' + mode + '.bin'), archive);
  console.log(mode, outdoors, 'exterior samples in', archive.length, 'bytes');
}
