/**
 * JavaScript implementation of native/worldgen/src/wang{,_finish}.rs.
 * Loaded only for cooperative generation or when a native region is unavailable.
 */
import { NollaPrng } from './nolla';
import { copyWangTile, traceWangPath } from '../telescope/wang-layout';
import type { TileRegion, TileResult } from './tile-layout';

type Image = TileRegion['image'];
type Room = TileResult['region']['pixelSceneRooms'][number];
type Atlas = {
  counts: number[]; variants: number; tiles: Uint8Array[]; randomWalls: boolean;
};
type Template = { size: number; palette: number[]; across: Atlas; down: Atlas };
const templates = new WeakMap<Image, Template>();
const WALL = 0xc0ffee;
const rgb = (pixels: Uint8Array, i: number) => pixels[3 * i] << 16 | pixels[3 * i + 1] << 8 | pixels[3 * i + 2];

function atlas(image: Image, top: number, width: number, height: number, counts: number[], rx: number, ry: number) {
  const cols = counts[0] * counts[1] * counts[2] * rx;
  const rows = counts[3] * counts[4] * counts[5] * ry;
  const bytes = width * height * 3;
  if (cols * (width + 3) > image.width || top + rows * (height + 3) > image.height ||
      cols * rows > 16384 || cols * rows * bytes > 8 * 1024 * 1024) return;
  const tiles: Uint8Array[] = [];
  let randomWalls = false;
  const rgba = image.data;
  for (let row = 0; row < rows; row++) for (let col = 0; col < cols; col++) {
    const first = (top + row * (height + 3) + 1) * image.width + col * (width + 3) + 1;
    const pixel = new Uint8Array(bytes);
    let dest = 0;
    for (let y = 0; y < height; y++) {
      let offset = (first + y * image.width) * 4;
      for (let x = 0; x < width; x++, offset += 4) {
        if (rgba[offset] === 192 && rgba[offset + 1] === 255 && rgba[offset + 2] === 238) randomWalls = true;
        pixel[dest++] = rgba[offset];
        pixel[dest++] = rgba[offset + 1];
        pixel[dest++] = rgba[offset + 2];
      }
    }
    tiles.push(pixel);
  }
  return { counts, variants: rx * ry, tiles, randomWalls };
}

function templateFor(image: Image): Template | undefined {
  const cached = templates.get(image);
  if (cached) return cached;
  if (image.width < 3 || image.width > 4096 || image.height > 4096 ||
      image.data.byteLength !== image.width * image.height * 4) return;
  const [a, b, c, d, rx, ry, size, kind] = Array.from({ length: 8 }, (_, i) => {
    const channel = image.width * 3 - 1 - i;
    return image.data[Math.floor(channel / 3) * 4 + channel % 3] ^ ((55 * i) & 255);
  });
  if (kind !== 192 || size < 4 || size > 100 || !(a && b && c && d && rx && ry)) return;
  const across = atlas(image, 2, size * 2, size, [b, c, d, a, b, c], rx, ry);
  const down = atlas(image, 4 + (size + 3) * a * b * c * ry, size, size * 2, [a, d, c, b, a, d], ry, rx);
  if (!across || !down) return;
  const template = { size, palette: [a, b, c, d], across, down };
  templates.set(image, template);
  return template;
}

function corners(grid: Uint8Array, cols: number, rows: number, palette: number[], rng: NollaPrng) {
  for (let y = 0, i = 0; y < rows; y++) for (let x = 0; x < cols; x++)
    grid[i++] = rng.NextU() % palette[(x - y + 1) & 3];
  const same = (i: number) => grid[i] === grid[i + cols + 1];
  for (let y = 0; y < rows - 3; y++) for (let x = 0; x < cols - 3; x++) {
    const i = y * cols + x, at = i + cols + 1;
    if (!same(i) || !same(i + 1) || !same(i + cols) || !same(at)) continue;
    const a = palette[(x - y + 1) & 3], b = palette[(x - y + 2) & 3];
    if (a > 1 && same(i + 2 * cols) && same(i + 2 * cols + 1))
      grid[at] = (grid[at] + 1 + rng.NextU() % (a - 1)) % a;
    else if (b > 1 && same(i + 2) && same(i + 2 + cols))
      grid[at + 1] = (grid[at + 1] + 1 + rng.NextU() % (b - 1)) % b;
  }
}

// The atlas encodes the first three corner colors, a variation, then the
// opposite three colors. Direct mixed-radix indexing requires one RNG draw.
function select(atlas: Atlas, grid: Uint8Array, i: number, step: number, across: number, rng: NollaPrng) {
  const [a, b, c, d, e] = atlas.counts, j = i + across;
  const first = grid[i] + a * (grid[i + step] + b * grid[i + step * 2]);
  const last = grid[j] + d * (grid[j + step] + e * grid[j + step * 2]);
  return first + a * b * c * (rng.NextU() % atlas.variants + atlas.variants * last);
}

function paint(t: Template, rng: NollaPrng, buffer: Uint8Array, width: number, height: number,
  ids: Int32Array, grid: Uint8Array, cols: number, rows: number) {
  const w = Math.min(width, 1024), h = Math.min(height, 1028), s = t.size;
  const columns = Math.ceil(w / s), lines = Math.ceil(h / s);
  corners(grid, cols, rows, t.palette, rng);
  // Include clipped dominoes. Each one still advances the shared stream.
  for (let y = -1; y < lines; y++) {
    const row = (y + 2) * cols;
    for (let x = (y + 3) & 3; x < columns + 3; x += 4) {
      const at = y * cols + x;
      if (y >= 0 && x) {
        const id = select(t.across, grid, row + x - 1, 1, cols, rng);
        if (x >= 3) ids[at - 3] = id;
        if (x >= 2) ids[at - 2] = id | 0x8000;
        copyWangTile(buffer, width * 3, w, h, (x - 3) * s, y * s, t.across.tiles[id], 2 * s, s);
      }
      if (x < columns) {
        const id = select(t.down, grid, row + x + 2, cols, 1, rng);
        if (y >= 0) ids[at] = id | 0x4000;
        ids[at + cols] = id | 0xc000;
        copyWangTile(buffer, width * 3, w, h, x * s, y * s, t.down.tiles[id], s, 2 * s);
      }
    }
  }
}

function reserve(buffer: Uint8Array, width: number, height: number, colors: readonly number[], rooms: Room[]) {
  const empty = (i: number) => {
    const value = rgb(buffer, i);
    return value === 0 || value === 0x323232;
  };
  for (let i = width * 4; i < width * height; i++) {
    const color = rgb(buffer, i);
    if (!color || color === 0xffffff || !colors.includes(color)) continue;
    const startX = i % width + 1, startY = Math.floor(i / width) + 1;
    let right = startX, bottom = startY;
    while (right < width && empty(startY * width + right)) right++;
    while (bottom < height && empty(bottom * width + startX)) bottom++;
    const endX = right - 1, endY = bottom - 1;
    if (endX > startX && endY > startY) {
      for (let y = startY; y <= endY; y++) for (let x = startX; x <= endX; x++) {
        const p = (y * width + x) * 3;
        buffer[p] = buffer[p + 2] = 255;
        buffer[p + 1] = 1;
      }
    }
    rooms.push({ color, startX, startY, endX, endY });
  }
}

function entrance(image: Image, pixels: Uint8Array, width: number, height: number, restore: boolean) {
  const w = Math.min(image.width, width), h = Math.min(image.height, height - 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const src = (y * image.width + x) * 4, p = ((y + 4) * width + x) * 3;
    if (!image.data[src + 3]) continue;
    const rgb = image.data[src] << 16 | image.data[src + 1] << 8 | image.data[src + 2];
    if (rgb !== 0xffffff) pixels[p] = pixels[p + 1] = pixels[p + 2] = restore || rgb === 66 ? 0 : 1;
  }
}

function gaps(pixels: Uint8Array, width: number, row: number) {
  const openings: { x: number; len: number }[] = [];
  let start = -1;
  for (let x = 0; x <= width; x++) {
    const color = x < width ? rgb(pixels, row * width + x) : -1;
    if (color === 0 || color === WALL) {
      if (start < 0) start = x;
    } else if (start >= 0) {
      openings.push({ x: start, len: x - start });
      start = -1;
    }
  }
  return openings;
}

function fill(pixels: Uint8Array, width: number, queue: number[], start: number, from: number, to: number) {
  if (from === to || rgb(pixels, start) !== from) return;
  function push(i: number) {
    if (rgb(pixels, i) !== from) return;
    pixels[i * 3] = to >>> 16;
    pixels[i * 3 + 1] = to >>> 8;
    pixels[i * 3 + 2] = to;
    queue.push(i);
  }
  push(start);
  while (queue.length) {
    const i = queue.pop()!, x = i % width;
    if (x > 0) push(i - 1);
    if (x + 1 < width) push(i + 1);
    if (i >= width) push(i - width);
    if (i + width < pixels.length / 3) push(i + width);
  }
}

function stream(seed: number, draws: number) {
  const rng = new NollaPrng(0);
  rng.SetRandomFromWorldSeed(seed);
  rng.Next();
  for (let i = 0; i < draws; i++) rng.Next();
  return rng;
}

function finish(r: TileRegion, pixels: Uint8Array, rooms: Room[], path: TileResult['path'], walls: boolean) {
  const { width, height, seed, ng, overlay, colors } = r;
  for (const room of rooms) for (let y = room.startY; y <= room.endY; y++)
    pixels.fill(0, (y * width + room.startX) * 3, (y * width + room.endX + 1) * 3);
  if (overlay) entrance(overlay, pixels, width, height, true);
  const queue: number[] = [];
  if (walls) {
    for (const { x, y } of path) fill(pixels, width, queue, y * width + x, WALL, 0);
    const coin = stream(seed, 0);
    for (let i = 4 * width; i < width * height; i++) {
      if (pixels[i * 3] === 192 && rgb(pixels, i) === WALL)
        fill(pixels, width, queue, i, WALL, coin.Next() < 0.5 ? 0xffffff : 0);
    }
  }
  if (colors) for (const [marker, options] of Object.entries(colors)) {
    const from = Number(marker);
    const rng = stream(seed + ng, 1 + width % 11 + (seed + ng) % 12);
    for (let i = 4 * width; i < width * height; i++) {
      if (rgb(pixels, i) === from)
        fill(pixels, width, queue, i, from, options[Math.floor(rng.Next() * options.length)] ?? 0);
    }
  }
}

export function repeatRegion(pixels: Uint8Array, width: number, height: number) {
  if (width > 1024) for (let y = 4; y < Math.min(1028, height); y++) {
    const begin = y * width * 3;
    for (let x = 1024; x < width; x += 1024)
      pixels.copyWithin(begin + x * 3, begin, begin + 3 * Math.min(1024, width - x));
  }
  for (let y = 1028; y < height; y += 1024)
    pixels.copyWithin(y * width * 3, 12 * width, (4 + Math.min(1024, height - y)) * width * 3);
}

export async function generateRegion(r: TileRegion, checkpoint?: (() => Promise<void> | undefined) | null):
  Promise<TileResult | undefined> {
  const t = templateFor(r.image);
  if (!t) return;
  const { width, height, minX, minY, start, blocked, overlay } = r;
  const xmax = Math.floor(Math.min(width, 1024) / t.size) + 6;
  const ymax = Math.floor(Math.min(height, 1028) / t.size) + 6;
  const tileIndices = new Int32Array(xmax * ymax), grid = new Uint8Array(xmax * ymax);
  const buffer = new Uint8Array(width * height * 3), pixelSceneRooms: Room[] = [];
  const total = r.seed + r.ng;
  const draws = Math.min(width, 1024) % 11 + total - 12 * Math.floor(total / 12);
  const base = stream(total, draws);
  if (!Number.isFinite(r.extra)) throw RangeError('Invalid tile retry count');
  for (let i = 0; i < r.extra; i++) base.Next();
  for (let retries = 0; ; retries++) {
    if (retries < 99) {
      const wait = checkpoint?.();
      if (wait) await wait;
    }
    const fixed = base.Seed === 2147483647;
    // NextU advances the warm state exactly one place for the next retry.
    paint(t, new NollaPrng(base.NextU()), buffer, width, height, tileIndices, grid, xmax, ymax);
    if (blocked) reserve(buffer, width, height, blocked, pixelSceneRooms);
    if (overlay) entrance(overlay, buffer, width, height, false);
    else if (start && !r.mine) for (let y = 0; y < Math.min(11, height); y++)
      buffer.fill(0, (y * width + start.x) * 3, (y * width + start.x + 7) * 3);
    let path: TileResult['path'] | null = [];
    if (r.checkPath && retries < 99) {
      const starts = start ? [start] : gaps(buffer, width, 4);
      const ends = gaps(buffer, width, height - 1);
      path = starts.length && ends.length ? traceWangPath(buffer, width, height, starts, ends) : null;
    }
    if (path || fixed) {
      path ??= [];
      finish(r, buffer, pixelSceneRooms, path, t.across.randomWalls || t.down.randomWalls);
      return { region: { buffer, width, height, tileIndices, xmax, ymax, tileSize: t.size,
        numHTiles: t.across.tiles.length, numVTiles: t.down.tiles.length, minX, minY, mapH: height - 4,
        pixelSceneRooms, pathStart: start }, path, retries };
    }
    // Reuse only the unobserved candidate. A completed region is never borrowed.
    buffer.fill(0);
    pixelSceneRooms.length = 0;
  }
}
