import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import sharp from 'sharp';
import type { Plugin } from 'vite';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { BIOME_BACKGROUND_MAP, CARVED_ROOM_BIOMES, STATIC_TERRAIN_BIOMES } from '../src/telescope/terrain-metadata.ts';
import { decodePngToRgba } from '../src/telescope/png-decode.ts';
import { reduceRgba2 } from '../src/telescope/rgba-reduction.js';
import { chunk, firstLevel, gridWidth, nativeLevel, worldColumns, worldRows } from '../src/regular-background/tiles.ts';

const moduleName = 'virtual:noitamap-regular-background';
const mod = (x: number, size: number) => ((x % size) + size) % size;

export async function regularBackdrop(root: string, watch: (path: string) => void) {
  async function read(file: string) {
    const path = resolve(root, 'lib/noita-telescope-vm', file);
    watch(path);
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
  const grid = Buffer.alloc(gridWidth * worldRows);
  const cells: Buffer[] = [];
  const ids = new Map<string, number>();
  for (let row = 0; row < worldRows; row++) for (let col = 0; col < gridWidth; col++) {
    const i = (row * worldColumns + col % worldColumns) * 4;
    const path = names.get(map.data[i] << 16 | map.data[i + 1] << 8 | map.data[i + 2]);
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
  return { grid, cells };
}

/** One WebP per unique detailed square. For wider views combine the small
 * squares into a single sheet per level to avoid dozens of requests. */
export async function bakeBackdropLevels(cells: Buffer[], emit: (name: string, bytes: Buffer) => string) {
  const levels: string[][] = [];
  for (let level = nativeLevel, size = chunk; level >= firstLevel; level--, size /= 2) {
    const pages = size >= 256 ? cells : [Buffer.concat(cells)];
    levels[level - firstLevel] = await Promise.all(pages.map(async (pixels, page) => {
      const raw = { width: size, height: pixels.length / (size * 4), channels: 4 as const };
      const bytes = await sharp(pixels, { raw }).webp({ lossless: true, effort: 3 }).toBuffer();
      const decoded = await sharp(bytes).ensureAlpha().raw().toBuffer();
      if (!decoded.equals(pixels)) throw Error('Regular background lost pixels at level ' + level);
      return emit('regular-bg-' + level + '-' + page + '.webp', bytes);
    }));
    if (size > 1) cells = cells.map(pixels => {
      const reduced = Buffer.alloc(size * size);
      reduceRgba2(pixels, size, size, reduced);
      return reduced;
    });
  }
  return levels;
}

export function regularBackgroundPlugin(root: string): Plugin {
  let production = false;
  return {
    name: 'regular-background',
    configResolved(config) { production = config.command === 'build'; },
    resolveId(name) { if (name === moduleName) return '\0' + name; },
    async load(name) {
      if (name !== '\0' + moduleName) return;
      const { grid, cells } = await regularBackdrop(root, file => this.addWatchFile(file));
      const levels = await bakeBackdropLevels(cells, (name, source) => {
        // The development server does not support emitting build assets.
        if (!production) return JSON.stringify('data:image/webp;base64,' + source.toString('base64'));
        const ref = this.emitFile({ type: 'asset', name, source });
        return 'import.meta.ROLLUP_FILE_URL_' + ref;
      });
      return `export const grid = atob("${grid.toString('base64')}"), cellCount = ${cells.length}, levels = [${levels.map(row => '[' + row.join(',') + ']').join(',')}]`;
    },
  };
}
