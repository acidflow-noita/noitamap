import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { buildEngineLattice } from '../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js';
import { createPlaneMaterialField } from '../src/telescope/plane-material-field.ts';
import { decodePngToRgba } from '../src/telescope/png-decode.ts';
import { REPEATED_TEMPLE_BIOMES, WORLD_TOP, WORLD_HEIGHT } from '../src/telescope/terrain-metadata.ts';
import { chunk, gridWidth, worldColumns, worldRows } from '../src/regular-background/tiles.ts';

/** The two static templates are Wang density/material maps. The six Hell
 * instances need their own noise, texture phase and vertical lattice offset.
 * No seed, scene decorations or generated world is used in this bake. */
export async function paintHellTemples(root: string,
  color: (x: number, y: number) => number, grid: Buffer, cells: Buffer[]) {
  const read = (file: string) => readFile(resolve(root, 'lib/noita-telescope-vm/data', file));
  const templates = [...REPEATED_TEMPLE_BIOMES].map(async biomeName => {
    const conf = GENERATOR_CONFIG[biomeName as keyof typeof GENERATOR_CONFIG];
    const coords: number[] = [];
    for (let i = 0; i < worldColumns * worldRows; i++)
      if (color(i % worldColumns, Math.floor(i / worldColumns)) === (conf.color & 0xffffff)) coords.push(i);
    const minX = coords[0] % worldColumns, minY = Math.floor(coords[0] / worldColumns);
    if (!('wangFile' in conf) || !conf.wangFile?.includes('/static/')) throw Error('Missing static template ' + biomeName);
    const png = await read(conf.wangFile.replace(/^\.\.\/data\//, ''));
    const { data, width, height } = decodePngToRgba(Uint8Array.from(png).buffer);
    // Match generateStaticTile's RGB rows and four-row Wang header.
    const buffer = Buffer.alloc(width * (height + 4) * 3);
    for (let i = 0, j = width * 12; i < data.length; i += 4, j += 3) {
      buffer[j] = data[i]; buffer[j + 1] = data[i + 1]; buffer[j + 2] = data[i + 2];
    }
    const w = width * 10, h = height * 10;
    // Henkevä's 1540px template extends four pixels beyond its 3x3 claim.
    const nx = Math.round(w / chunk), ny = Math.round(h / chunk);
    if (coords.length !== nx * ny || coords.some((c, i) =>
      c !== (minY + Math.floor(i / nx)) * worldColumns + minX + i % nx ||
      color(c % worldColumns, worldRows - 1) !== (GENERATOR_CONFIG.the_end.color & 0xffffff)))
      throw Error('Unexpected Regular Hell layout for ' + biomeName);
    return { biomeName, minX, minY, w, h, width, mapH: height, buffer, coords };
  });
  const [layers, raw, layout, materials] = await Promise.all([
    Promise.all(templates), read('material_atlas.bin'), read('material_atlas.json'), read('material_data.json'),
  ]);
  const atlas = JSON.parse(layout.toString());
  if (raw.length !== atlas.width * atlas.height * 4) throw Error('Invalid material atlas');
  const files = new Map<string, string>(JSON.parse(materials.toString())
    .filter((m: { tags: string }) => m.tags?.includes('[static]'))
    .map((m: { name: string; texture: string }) => [m.name, m.texture]));
  const textures = MATERIAL_NAMES_BY_ID.map(name => atlas.textures[files.get(name)!]);
  const lattice = buildEngineLattice(layers, GENERATOR_CONFIG, worldColumns, worldRows);
  const bottom = Uint32Array.from({ length: worldColumns }, (_, x) => color(x, worldRows - 1));
  const pixels = Uint32Array.from({ length: worldColumns * worldRows }, (_, i) => bottom[i % worldColumns]);
  const field = createPlaneMaterialField(lattice, pixels, worldColumns);
  // All cells in these two rectangles are The End. The neighboring wall
  // can intrude into Ominous's empty margin, so leave that seam to the seed.
  const end = GENERATOR_CONFIG.the_end.color & 0xffffff;
  for (const { coords } of layers) for (const index of coords) {
    const cx = index % worldColumns, cy = Math.floor(index / worldColumns);
    for (const pw of [-1, 0, 1]) {
      const col = cx + (pw + 1) * worldColumns;
      const pos = (worldRows + cy) * gridWidth + col;
      const base = cells[grid[pos] - 1];
      if (!base) throw Error('Missing Hell background');
      const out = Buffer.from(base);
      const x0 = (col - 1.5 * worldColumns) * chunk, y0 = WORLD_TOP + WORLD_HEIGHT + cy * chunk;
      const right = bottom[cx + 1] === end ? chunk : chunk - 42;
      for (let row = 0; row < chunk; row++) for (let col = 0; col < right; col++) {
        const x = x0 + col, y = y0 + row, id = field(x, y, end);
        if (id <= 0) continue;
        const dest = (row * chunk + col) * 4, rect = textures[id];
        // Never double-composite translucent materials under the live layer.
        if (!rect) continue;
        const [left, top, w, h] = rect;
        const src = ((top + y % h) * atlas.width + left + ((x % w) + w) % w) * 4;
        if (raw[src + 3] === 255) out.writeUInt32LE(raw.readUInt32LE(src), dest);
      }
      if (!out.equals(base)) {
        const id = cells.push(out);
        if (id > 255) throw Error('Too many Regular background textures');
        grid[pos] = id;
      }
    }
  }
}
