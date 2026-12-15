import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { BIOME_BACKGROUND_MAP, CARVED_ROOM_BIOMES, STATIC_TERRAIN_BIOMES } from '../src/telescope/terrain-metadata.ts';
import { decodePngToRgba } from '../src/telescope/png-decode.ts';
import { chunk, gridWidth, worldColumns, worldRows } from '../src/regular-background/tiles.ts';
import { paintHellTemples } from './regular-hell-temples.ts';

const mod = (x: number, size: number) => ((x % size) + size) % size;

export async function regularBackdrop(root: string) {
  async function read(file: string) {
    const path = resolve(root, 'lib/noita-telescope-vm', file);
    const bytes = await readFile(path);
    return decodePngToRgba(Uint8Array.from(bytes).buffer);
  }
  const names = new Map<number, string>();
  for (const [biome, path] of Object.entries(BIOME_BACKGROUND_MAP)) {
    if (STATIC_TERRAIN_BIOMES.has(biome) || CARVED_ROOM_BIOMES.has(biome)) continue;
    const info = GENERATOR_CONFIG[biome as keyof typeof GENERATOR_CONFIG];
    if (info) names.set(info.color & 0xffffff, path);
  }
  const [map, textures] = await Promise.all([
    read('data/biome_maps/biome_map.png'),
    Promise.all([...new Set(names.values())].map(async path => [path, await read(path)] as const)).then(rows => new Map(rows)),
  ]);
  if (map.width !== worldColumns || map.height !== worldRows) throw Error('Unexpected Regular biome dimensions');
  const color = (col: number, row: number) => {
    const i = (row * worldColumns + col) * 4;
    return map.data[i] << 16 | map.data[i + 1] << 8 | map.data[i + 2];
  };
  const grid = Buffer.alloc(gridWidth * worldRows * 2);
  const cells: Buffer[] = [];
  const ids = new Map<string, number>();
  for (let row = 0; row < worldRows * 2; row++) for (let col = 0; col < gridWidth; col++) {
    const path = names.get(color(col % worldColumns, Math.min(row, worldRows - 1)));
    if (!path) continue;
    const image = textures.get(path)!;
    // Coordinates are relative to the middle world's biome-map origin.
    // Wandcave's 96px pattern shifts by 32px from one world to the next.
    const x = mod((col - worldColumns) * chunk, image.width), y = row * chunk % image.height;
    const key = [path, x, y].join('/');
    let id = ids.get(key);
    if (id === undefined) {
      const pixels = Buffer.alloc(chunk * chunk * 4);
      const dst = new Uint32Array(pixels.buffer, pixels.byteOffset, chunk * chunk);
      const src = new Uint32Array(image.data.buffer, image.data.byteOffset, image.width * image.height);
      for (let py = 0; py < chunk; py++) {
        const start = (py + y) % image.height * image.width;
        for (let px = 0; px < chunk; px++) dst[py * chunk + px] = src[start + (px + x) % image.width];
      }
      if (image.data.some((v, k) => k % 4 === 3 && v !== 255)) throw Error('Nonopaque background ' + path);
      id = cells.push(pixels);
      if (id > 255) throw Error('Too many Regular background textures');
      ids.set(key, id);
    }
    grid[row * gridWidth + col] = id;
  }
  const temples = { grid: Buffer.from(grid), cells: cells.slice() };
  await paintHellTemples(root, color, temples.grid, temples.cells);
  return { grid, cells, temples };
}
