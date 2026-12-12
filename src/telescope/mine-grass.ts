import { BIOME_ENGINE, MATERIAL_NAMES_BY_ID } from '../../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import flags from '../../lib/noita-telescope-vm/data/biome_flags.json' with { type: 'json' };

const color = Number(flags.biomes.find(b => b.xmlName === 'coalmine_alt')!.color);
export const COLLAPSED_MINES_SLOT = BIOME_ENGINE.findIndex(b => b.color === color);
export const GRASS_ID = MATERIAL_NAMES_BY_ID.indexOf('grass');
export const SOIL_ID = MATERIAL_NAMES_BY_ID.indexOf('soil');
export const SAND_STATIC_ID = MATERIAL_NAMES_BY_ID.indexOf('sand_static');

/** Noita 9dbd52c, 0x73b9df–0x73bb81. In coalmine_alt.xml the two grass
 * components write into air immediately above soil, or above sand_static
 * with occupied cells on both sides of its support. The physical chunk
 * selects the rules. Individual material samples still use biome wobble.
 * At 0x921620 each component is activated once per chunk. Every seven-cell
 * window in the probability hash accepts at least four proposals for these
 * components, so the first and last proposals can fall outside the chunk.
 * This is the initial grass layer, before growing sprites and scene stamps. */
export function mineGrassAt(x: number, y: number, materialAt: (x: number, y: number) => number): boolean {
  const column = x & 511;
  if (column === 0 || column === 511 || (y & 511) === 511 || materialAt(x, y) !== 0) return false;
  const support = materialAt(x, y + 1);
  return support === SOIL_ID || (support === SAND_STATIC_ID &&
    materialAt(x - 1, y + 1) > 0 && materialAt(x + 1, y + 1) > 0);
}
