import flags from '../../lib/noita-telescope-vm/data/biome_flags.json' with { type: 'json' };
import { MATERIAL_NAMES_BY_ID } from '../../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { resolveCellFull } from '../../lib/noita-telescope-vm/js/engine_resolve/chunk_wobble.js';
import { pyramidCeilingAnchors } from './vegetation-anchors';

export const PYRAMID_COLOR = Number(flags.biomes.find(b => b.xmlName === 'pyramid')!.color);
export const CEILING_PLANT_ID = MATERIAL_NAMES_BY_ID.indexOf('ceiling_plant_material');
const fixed = new Set(flags.biomes.filter(b => b.noise_biome_edges === 0).map(b => Number(b.color)));
const hasNoise = (color: number) => !fixed.has(color);

/** Look up the biome on the map pitch while keeping noise and RNG coordinates
 * absolute. Only the caller's original, pre-scene material field is sampled. */
export function pyramidPlants(
  seed: number, pixels: Uint32Array, worldSize: number,
  materialAt: (x: number, y: number) => number, x0: number, y0: number,
): { x: number; y: number }[] {
  const row = Math.floor(y0 / 512) + 14;
  const col = Math.floor(x0 / 512) + worldSize / 2;
  const colorAt = (x: number, y: number) => pixels[y * worldSize + x] & 0xffffff;
  if (row < 0 || row >= 48 || colorAt((col % worldSize + worldSize) % worldSize, row) !== PYRAMID_COLOR)
    return [];
  const map = { w: worldSize, colorAt };
  const cell = { cx: 0, cy: 0, color: 0 };
  const isPyramidAt = (x: number, y: number) => {
    resolveCellFull(map, x, y, hasNoise, cell);
    return cell.color === PYRAMID_COLOR;
  };
  return pyramidCeilingAnchors(seed, x0, y0, (x, y) => materialAt(x, y) > 0, isPyramidAt)
    .filter(({ x, y }) => materialAt(x, y) === 0);
}
