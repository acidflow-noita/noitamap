// Run once for each dynamic-main-branch-{left,middle,right} Pages project.
// node --import tsx build_scripts/prepaint-regular-capture.mjs <source-public> <new-public>
// The input is the public root containing maps/, or a local mirror of that host.
// Keep the generated currentVersion.txt on upload. Replacing it with a bare
// timestamp would cause the viewer to repaint an already finished capture.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import sharp from 'sharp';
import { regularBackdrop } from './regular-background.ts';
import { levelSize, reduce2 } from './terrain-pyramid.mjs';
import { backdropCells, chunk, firstLevel, gridWidth, includesTemple, nativeLevel, overlap, regularCaptureColumn, stampBackdrop, worldRows } from '../src/regular-background/tiles.ts';

const root = resolve(import.meta.dirname, '..');
const format = 'regular-bg-v1';
const proof = 'regular-background.json';
const stamp = 'currentVersion.txt';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const words = bytes => new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);

async function decode(bytes, width, height) {
  const image = sharp(bytes, { limitInputPixels: (chunk + 2 * overlap) ** 2 });
  const info = await image.metadata();
  if (info.format !== 'webp' || info.width !== width || info.height !== height || info.pages > 1)
    throw Error(`Expected a single ${width}x${height} WebP`);
  return image.ensureAlpha().raw().toBuffer();
}

async function encode({ data, width, height }) {
  const output = await sharp(data, { raw: { width, height, channels: 4 } })
    .webp({ lossless: true, effort: 3 }).toBuffer();
  if (!(await decode(output, width, height)).equals(data)) throw Error('WebP round trip changed pixels');
  return output;
}

export async function paintCaptureTile(bytes, tile, bounds, grid, cells, mixed) {
  const span = (extent, index) =>
    Math.min(extent, (index + 1) * chunk + overlap) - Math.max(0, index * chunk - overlap);
  const width = span(bounds.width, tile.x), height = span(bounds.height, tile.y);
  const data = await decode(bytes, width, height);
  const regions = backdropCells(grid, tile, width, height);
  if (!regions.length) return { bytes, data, width, height };
  const pixels = words(data), before = Buffer.from(data);
  const size = 2 ** (tile.level - firstLevel);
  const x0 = Math.max(0, tile.x * chunk - overlap), y0 = Math.max(0, tile.y * chunk - overlap);
  for (const cell of regions) {
    const col = (x0 + cell.left) / size, row = (y0 + cell.top) / size;
    const index = (row - worldRows) * gridWidth + tile.column + col;
    const reduced = mixed !== undefined && tile.level < nativeLevel;
    const art = (reduced && mixed.get(index)) || cells[cell.tile];
    stampBackdrop(pixels, width, cell, words(art), size, reduced);
    if (!mixed || reduced || col !== tile.x || row !== tile.y ||
        cell.left + chunk > width || cell.top + chunk > height) continue;
    // Preserve authored pixels inside a generated cell *before* reducing it.
    // Most cells are a single repeated background. Allocate a private mip
    // chain only where the original 1x capture also contains artwork.
    let core;
    for (let y = 0; y < chunk; y++) {
      const start = ((cell.top + y) * width + cell.left) * 4;
      const line = data.subarray(start, start + chunk * 4), offset = y * chunk * 4;
      if (!core && line.equals(art.subarray(offset, offset + chunk * 4))) continue;
      core ??= Buffer.from(art);
      core.set(line, offset);
    }
    if (core) mixed.set(index, core);
  }
  if (!data.equals(before)) bytes = await encode({ data, width, height });
  return { bytes, data, width, height };
}

// Filter each painted cell, including its authored details, from the native
// image. Outside those cells keep the original DZI. Below one texel per
// chunk, reduce the entire finished thumbnail together.
export async function paintRegularPyramid(source, destination, image, column, backdrop) {
  const grid = backdrop.grid.toString('latin1');
  let cells = backdrop.cells;
  const mixed = new Map();
  const temples = backdrop.temples;
  const templeGrid = temples?.grid.toString('latin1');
  // Keep the completed base and the loading variant independent. The latter
  // is used only until the first live terrain frame or daily overlay.
  let stone = temples?.cells.slice(cells.length), templeThumbnail;
  const variants = createHash('sha256');
  let templeTiles = 0;
  async function writeVariant(path, image) {
    const bytes = await encode(image);
    await writeFile(join(destination, 'temples', path), bytes, { flag: 'wx' });
    return digest(bytes);
  }
  // Proof records use descending levels then row-major order, independent
  // of completion order. Hash each UTF-8 line as <level>/<x>_<y>.webp <sha256> followed by LF.
  const capture = createHash('sha256'), result = createHash('sha256');
  let tileCount = 0, paintedTiles = 0, thumbnail;
  for (let level = nativeLevel; level >= 0; level--) {
    const folder = String(level);
    await mkdir(join(destination, folder), { recursive: true });
    if (temples) await mkdir(join(destination, 'temples', folder), { recursive: true });
    const bounds = levelSize(+image.Size.Width, +image.Size.Height, nativeLevel, level);
    if (level < firstLevel) {
      thumbnail = reduce2(thumbnail.data, thumbnail.width, thumbnail.height);
      const bytes = await encode(thumbnail);
      await writeFile(join(destination, folder, '0_0.webp'), bytes, { flag: 'wx' });
      result.update(folder + '/0_0.webp ' + digest(bytes) + '\n');
      if (temples) {
        templeThumbnail = reduce2(templeThumbnail.data, templeThumbnail.width, templeThumbnail.height);
        const path = folder + '/0_0.webp';
        variants.update(path + ' ' + await writeVariant(path, templeThumbnail) + '\n');
        templeTiles++;
      }
      tileCount++;
      continue;
    }
    const columns = Math.ceil(bounds.width / chunk), rows = Math.ceil(bounds.height / chunk);
    // Bound the active decode and encode buffers on large captures.
    for (let i = 0; i < columns * rows; i += 4) {
      const batch = await Promise.allSettled(Array.from({ length: Math.min(4, columns * rows - i) }, async (_, j) => {
        const x = (i + j) % columns, y = Math.floor((i + j) / columns);
        const path = folder + '/' + x + '_' + y + '.webp';
        const input = await readFile(join(source, path));
        const tile = await paintCaptureTile(input, { x, y, level, column }, bounds, grid, cells, mixed)
          .catch(error => { throw Error(path + ' ' + error.message, { cause: error }); });
        if (level === firstLevel) thumbnail = tile;
        let variant;
        if (temples && includesTemple({ level, x, y })) {
          const { width, height } = tile;
          const data = Buffer.from(tile.data);
          const regions = backdropCells(templeGrid, { x, y, level, column }, width, height);
          for (const cell of regions) {
            if (cell.tile < cells.length) continue;
            const size = 2 ** (level - firstLevel);
            // A future capture might already contain temple pixels. Never
            // cover those up, even in a temporary loading image.
            if (level === nativeLevel && cell.left >= 0 && cell.left < chunk && cell.top >= 0 && cell.top < chunk &&
                mixed.has((y - worldRows) * gridWidth + column + x)) throw Error('Nonempty Hell temple ' + path);
            stampBackdrop(words(data), width, cell, words(stone[cell.tile - cells.length]), size, true);
          }
          const image = { width, height, data };
          if (level === firstLevel) templeThumbnail = image;
          variant = await writeVariant(path, image);
        }
        if (tile.bytes === input) await copyFile(join(source, path), join(destination, path),
          constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
        else {
          await writeFile(join(destination, path), tile.bytes, { flag: 'wx' });
          paintedTiles++;
        }
        const inputHash = digest(input);
        return [path, inputHash, tile.bytes === input ? inputHash : digest(tile.bytes), variant];
      }));
      for (const item of batch) {
        if (item.status === 'rejected') throw item.reason;
        const [path, inputHash, outputHash, variant] = item.value;
        if (variant) {
          variants.update(path + ' ' + variant + '\n');
          templeTiles++;
        }
        capture.update(path + ' ' + inputHash + '\n');
        result.update(path + ' ' + outputHash + '\n');
        tileCount++;
      }
    }
    if (level > firstLevel) {
      const size = 2 ** (level - firstLevel);
      cells = cells.map(data => reduce2(data, size, size).data);
      if (temples) stone = stone.map(data => reduce2(data, size, size).data);
      for (const [id, data] of mixed) mixed.set(id, reduce2(data, size, size).data);
    }
  }
  return { tileCount, paintedTiles, mixedCells: mixed.size, reducedTiles: firstLevel,
    templeTiles, templeSha256: variants.digest('hex'),
    sourceDetailSha256: capture.digest('hex'), tilesSha256: result.digest('hex') };
}

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

export async function prepaintRegularCapture(input, output) {
  const source = await realpath(input), requested = resolve(output);
  if (await exists(requested)) throw Error('Choose a new output directory');
  // Resolve symlinked parents before making even an empty output directory.
  let parent = dirname(requested);
  while (!await exists(parent)) parent = dirname(parent);
  const destination = resolve(await realpath(parent), relative(parent, requested));
  if (source === dirname(source) || destination === source || destination.startsWith(source + sep))
    throw Error('The output must be outside the source tree');

  const files = new Set();
  for (const item of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (item.isDirectory()) continue;
    if (!item.isFile()) throw Error('Only regular files are supported: ' + item.name);
    files.add(relative(source, join(item.parentPath, item.name)));
  }
  const catalog = JSON.parse(await readFile(join(root, 'src/data/tilesources.json'), 'utf8'));
  const pathOf = entry => new URL(entry.url).pathname.slice(1).split('/').join(sep);
  const captures = catalog['dynamic-main-branch'].filter(entry => files.has(pathOf(entry)));
  if (captures.length !== 1) throw Error('Expected one published Regular capture under maps/');
  const entry = captures[0], descriptor = pathOf(entry), tiles = descriptor.slice(0, -4) + '_files';
  const raw = await readFile(join(source, descriptor)), dzi = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
  if (dzi?.Image?.Format !== 'webp' || !isDeepStrictEqual(dzi, JSON.parse(entry.dziContent)))
    throw Error('Regular DZI differs from the catalog');
  const column = regularCaptureColumn(entry);
  const sourceVersion = files.has(stamp) ? (await readFile(join(source, stamp), 'utf8')).trim() : null;
  if (files.has(proof) || sourceVersion?.startsWith('regular-bg-')) throw Error('Capture already painted');

  // Reject partial mirrors before doing any image work. Lower thumbnails
  // are derived from level 8 and need not be present in the input.
  for (let level = nativeLevel; level >= 0; level--) {
    const { width, height } = levelSize(+dzi.Image.Size.Width, +dzi.Image.Size.Height, nativeLevel, level);
    for (let y = 0; y * chunk < height; y++) for (let x = 0; x * chunk < width; x++) {
      const path = join(tiles, String(level), x + '_' + y + '.webp');
      if (!files.delete(path) && level >= firstLevel) throw Error('Missing Regular tile ' + path);
    }
  }
  for (const file of files) {
    if (file.startsWith(tiles + sep) && file.endsWith('.webp')) throw Error('Unexpected Regular tile ' + file);
  }
  await mkdir(dirname(destination), { recursive: true });
  const stage = await mkdtemp(join(dirname(destination), '.prepaint-'));
  try {
    const backdrop = await regularBackdrop(root);
    const summary = await paintRegularPyramid(join(source, tiles), join(stage, tiles), dzi.Image, column, backdrop);
    for (const path of files) {
      if (path === stamp) continue;
      await mkdir(dirname(join(stage, path)), { recursive: true });
      await copyFile(join(source, path), join(stage, path), constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    }
    const version = format + '-' + Math.floor(Date.now() / 1000);
    const art = createHash('sha256').update(backdrop.grid);
    for (const cell of backdrop.cells) art.update(cell);
    art.update(backdrop.temples.grid);
    for (const cell of backdrop.temples.cells.slice(backdrop.cells.length)) art.update(cell);
    const manifest = { format, version, sourceVersion, url: entry.url, descriptorSha256: digest(raw),
      backdropSha256: art.digest('hex'), ...summary };
    await writeFile(join(stage, proof), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    await writeFile(join(stage, stamp), version, { flag: 'wx' });
    if (await exists(destination)) throw Error('Output appeared during the bake');
    await rename(stage, destination);
    return manifest;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) {
    console.error('Usage: node --import tsx build_scripts/prepaint-regular-capture.mjs <source-public> <new-public>');
    if (process.argv[2] !== '--help') process.exitCode = 1;
  } else {
    console.log(JSON.stringify(await prepaintRegularCapture(process.argv[2], process.argv[3]), null, 2));
  }
}
