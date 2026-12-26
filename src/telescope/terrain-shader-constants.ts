import flags from '../../lib/noita-telescope-vm/data/biome_flags.json' with { type: 'json' };

export const WATER_SHORE_FLAG = 1 << 13;
export const SHORE_DONOR_FLAG = 1 << 14;

/** Shared by the CPU sampler and build-time GLSL constants. The shader
 * compiler reads data literals only, without importing the game resolvers. */
export function mineGrassIds(biomes: readonly { color: number }[], materials: readonly string[]) {
  const color = Number(flags.biomes.find(b => b.xmlName === 'coalmine_alt')?.color);
  const ids = {
    COLLAPSED_MINES_SLOT: biomes.findIndex(b => b.color === color),
    GRASS_ID: materials.indexOf('grass'),
    SOIL_ID: materials.indexOf('soil'),
    SAND_STATIC_ID: materials.indexOf('sand_static'),
  };
  if (Object.values(ids).some(id => id < 0)) throw Error('Missing terrain mine grass input');
  return ids;
}
