import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { encode } from 'fast-png';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { chunk, worldColumns, worldRows } from '../src/regular-background/tiles.ts';
import { resolveCellFull } from '../src/worldgen/terrain/chunk-wobble.ts';
import { decodePngToRgba, type RawImageData } from '../src/telescope/png-decode.ts';
import { BIOME_BACKGROUND_MAP, WORLD_TOP } from '../src/telescope/terrain-metadata.ts';
import { hasEdgeNoise } from '../src/telescope/water-shore.ts';

const base = GENERATOR_CONFIG.snowcastle.color & 0xffffff;
const cavern = GENERATOR_CONFIG.snowcastle_cavern.color & 0xffffff;
const span = 42; // Maximum displacement in resolveCellFull.

function rgb(image: RawImageData, x: number, y: number) {
  const p = (y * image.width + x) * 4, d = image.data;
  return d[p] << 16 | d[p + 1] << 8 | d[p + 2];
}

/** The capture stops at a square chunk boundary. Resolve the narrow strips
 * of Hiisi background behind the generated cells once at build time. Noise
 * uses absolute world coordinates, so each parallel world has its own cut. */
export async function buildCavernEdges(root: string, watch: (file: string) => void) {
  const read = async (relative: string) => {
    const path = resolve(root, 'lib/noita-telescope-vm', relative);
    watch(path);
    return decodePngToRgba(Uint8Array.from(await readFile(path)).buffer);
  };
  const [layout, hiisi, cave, left, right] = await Promise.all([
    read('data/biome_maps/biome_map.png'), read(BIOME_BACKGROUND_MAP.snowcastle),
    read(BIOME_BACKGROUND_MAP.snowcastle_cavern),
    read('data/pixel_scenes/snowcastle/side_cavern_left.png'),
    read('data/pixel_scenes/snowcastle/side_cavern_right.png'),
  ]);
  if (layout.width !== worldColumns || layout.height !== worldRows) throw Error('Unexpected Regular biome map');
  const map = { w: worldColumns, colorAt: (x: number, y: number) => rgb(layout, x, y) };
  const rows: { pw: number; x: number; y: number; scene?: string }[] = [];
  const strips: Uint8Array[] = [];
  const cell = {};
  for (let cy = 0; cy < worldRows; cy++) for (let cx = 0; cx < worldColumns; cx++) {
    if (map.colorAt(cx, cy) !== cavern) continue;
    const east = map.colorAt(cx - 1, cy) === base;
    if (!east && map.colorAt(cx + 1, cy) !== base) throw Error('Missing Hiisi Base neighbor');
    const start = east ? 0 : chunk - span;
    for (const pw of [-1, 0, 1]) {
      const x = (cx - worldColumns / 2 + pw * worldColumns) * chunk + start, y = cy * chunk + WORLD_TOP;
      const edge = new Uint8Array(span * chunk * 4);
      const air = pw === 0 ? new Uint8Array(edge.length) : null;
      for (let dy = 0; dy < chunk; dy++) for (let dx = 0; dx < span; dx++) {
        const wx = x + dx, wy = y + dy;
        const neighbor = resolveCellFull(map, wx, wy, hasEdgeNoise, cell).color === base;
        // LoadPixelScene overlaps the base by 50 pixels. A FORCE AIR cut
        // beyond the backdrop still needs a backing, only on the active side.
        if (!neighbor && (!air || rgb(east ? right : left, start + dx + (east ? 50 : -50), dy) !== 66)) continue;
        const tex = neighbor ? hiisi : cave;
        const tx = ((wx + worldColumns * chunk / 2) % tex.width + tex.width) % tex.width;
        const p = (((wy - WORLD_TOP) % tex.height) * tex.width + tx) * 4;
        (neighbor ? edge : air!).set(tex.data.subarray(p, p + 4), (dy * span + dx) * 4);
      }
      strips.push(edge);
      rows.push({ pw, x, y });
      if (air) {
        strips.push(air);
        rows.push({ pw, x, y, scene: east ? 'side_cavern_right' : 'side_cavern_left' });
      }
    }
  }
  if (strips.length !== 8) throw Error('Missing Regular cavern layout');
  const pixels = Buffer.concat(strips);
  const png = encode({ width: span, height: rows.length * chunk, data: pixels, channels: 4 }, { zlib: { level: 9 } });
  return { rows, width: span, height: chunk, url: 'data:image/png;base64,' + Buffer.from(png).toString('base64') };
}
