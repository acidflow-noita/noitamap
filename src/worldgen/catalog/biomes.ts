/*! Derived from Lymm37/noita-telescope, copyright (c) 2026 Lymm, MIT. See ../wands/LICENSE.txt. */
import { biomeRows, Cave, Empty, Optional, Room } from './biome-rows.ts';

type Biome = {
  color: number;
  name: string;
  enabled: boolean;
  optional?: true;
  hasStuff?: false;
  wangFile?: string;
  fillMaterial?: string;
  fillApprox?: true;
  sceneOnly?: true;
  randomColors?: Record<number, number[]>;
  pois: unknown[];
};

const basinColors = [0x93cb4c, 0x93cb4d, 0x93cb4e, 0x93cb4f, 0x93cb5a, 0x5a9628, 0x6dcb28];

/** The template loader writes buffers to individual biome entries. Keep
 * those and every other mutable value private to one generation mode. */
export function biomeIndex(full: boolean) {
  const config: Record<string, Biome> = {};
  const names: Record<number, string> = {};
  const wang = new Set<number>(), rooms = new Set<number>();
  const fill: Record<number, string> = {}, layers: Record<number, string> = {};
  for (const [id, rgb, name, flags = 0, tile, material] of biomeRows) {
    if (!full && id === 'hills_tower') continue;

    const entry = { color: 0xff000000 + rgb } as Biome;
    if (full) {
      // Keep key order for the two authored rooms whose fill value was
      // recorded after the room flag. Both are air except at the rim.
      const roomFirst = id === 'watercave' || id === 'roadblock';
      if (roomFirst) entry.sceneOnly = true;
      if (material) {
        entry.fillMaterial = fill[rgb] = material;
        if (!(flags & Room)) layers[rgb] = material;
      }
      if (flags & Room) {
        if (!roomFirst) entry.sceneOnly = true;
        rooms.add(rgb);
      }
      if (flags & Cave) entry.fillApprox = true;
    }
    if (flags & Empty) entry.hasStuff = false;
    if (tile) {
      entry.wangFile = '../data/wang_tiles/' + tile + '.png';
      wang.add(rgb);
    }
    if (flags & Optional) entry.optional = true;
    entry.name = name;
    if (id === 'liquidcave') entry.randomColors = { 118766: [16279656, 8376042, 10704543, 12726357, 786405] };
    entry.enabled = full || id !== 'lake_deep';
    entry.pois = [];
    config[id] = entry;
    names[rgb] = id;
  }
  // The fill pass historically enumerates numeric keys in ascending order.
  // Tile and scene passes follow authored order, including any shared RGBs.
  const fills = new Set(Object.keys(fill).map(Number));
  return {
    GENERATOR_CONFIG: config, BIOME_COLOR_TO_NAME: names, BIOME_COLORS_WITH_TILES: wang,
    HOLY_MOUNTAIN_BASIN_COLORS: new Set(basinColors), SCENE_ONLY_COLORS: rooms,
    FILL_BIOME_MATERIALS: fill, FILL_BIOME_COLORS: fills, FILL_LAYER_MATERIALS: layers,
    FILL_LAYER_COLORS: new Set(Object.keys(layers).map(Number)),
    BIOME_COLORS_WITH_TERRAIN: new Set([...wang, ...fills]),
  };
}
