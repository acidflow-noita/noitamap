/** Adapted from noita-telescope, copyright 2026 Lymm, MIT.
 * See ../telescope/starting-equipment/LICENSE.txt. */
import type { Bands, Layer, Raster } from './tile-overlays';
import type { createBiomeLookup } from './biome-lookup';
import { edgeDirection } from './edge-noise';

export const edgeNoiseOverlayExceptions = new Set([
  'secret_lab', 'wizardcave_entrance', 'roboroom', 'meatroom', 'ghost_secret', 'mestari_secret',
  'boss_arena_top', 'boss_arena', 'temple_altar', 'temple_altar_left', 'temple_altar_right',
  'temple_altar_right_snowcave', 'temple_altar_right_snowcastle', 'temple_wall_ending', 'temple_wall',
  'solid_wall_temple', 'friend_1', 'friend_2', 'friend_3', 'friend_4', 'friend_5', 'friend_6',
  'rock_room', 'snowcave_tunnel', 'mountain_left_stub', 'mountain_right_stub', 'mountain_tree',
  'pyramid_hallway', 'pyramid_right', 'pyramid_entrance', 'pyramid_left', 'pyramid_top',
  'robot_egg', 'moon_room', 'gun_room', 'null_room', 'song_room', 'ocarina', 'gourd_room', 'alchemist_secret',
  'snowcastle_cavern', 'essenceroom_air', 'essenceroom', 'essenceroom_hell', 'essenceroom_alc',
  'mystery_teleport', 'roadblock', 'sky_light_injector', 'lava', 'lake', 'lavalake', 'watercave', 'empty',
  'lava_90percent', 'solid_wall_tower_10', 'greed_room', 'boss_victoryroom', 'hills', 'hills_tower', 'hills2',
  'desert', 'winter',
]);
export const transparentBackgroundExceptions = new Set([
  'biome_watchtower', 'biome_potion_mimics', 'biome_darkness', 'biome_boss_sky', 'biome_barren', 'clouds', 'the_sky',
]);

export const chunkRasterStart = (index: number) => Math.trunc(index * 512 / 10);
export const chunkAtRasterTile = (tile: number) =>
  tile >= 0 ? Math.ceil((tile + 1) * 10 / 512) - 1 : Math.floor(tile * 10 / 512);

type Settings = Record<string, unknown>;
type Lookup = ReturnType<typeof createBiomeLookup>['getBiomeAtWorldCoordinates'];
type Materials = Record<number, string>;

export function createFillColors(settings: Settings, config: Record<string, { color: number }>,
  wang: Record<string, string>, conversions: Record<number, number>, terrain: Materials, scenes: Materials) {
  const cache = new Map<string, number>();
  let recolor = settings.recolorMaterials;

  function materialDisplayColor(name: string) {
    const raw = parseInt(wang[name], 16) & 0xffffff;
    return settings.recolorMaterials ? conversions[raw] ?? raw : raw;
  }
  function display(name: string) {
    if (name === undefined) return;
    if (recolor !== settings.recolorMaterials) {
      recolor = settings.recolorMaterials;
      cache.clear();
    }
    let value = cache.get(name);
    if (value === undefined) cache.set(name, value = materialDisplayColor(name));
    return value;
  }
  function terrainFillColor(color: number) { return display(terrain[color]); }
  function terrainFillColorForBiome(name: string) {
    if (config[name]) return terrainFillColor(config[name].color & 0xffffff);
  }
  // Room-only fills may color the scene without making the whole chunk solid.
  function sceneMaterialFillColorForBiome(name: string) {
    if (config[name]) return display(scenes[config[name].color & 0xffffff]);
  }
  return { materialDisplayColor, terrainFillColor, terrainFillColorForBiome, sceneMaterialFillColorForBiome };
}

function adjacent(value: number, direction: number) {
  const local = ((value % 512) + 512) % 512;
  return direction < 0 ? value - local - 1 : value + 512 - local;
}

export function createFillPainter(settings: Settings, names: Record<number, string>, lookup: Lookup) {
  const except = (name: string | null) => name !== null && edgeNoiseOverlayExceptions.has(name);
  function getTileOverlayBiome(map: Bands, x: number, y: number, ng: boolean, mode: string, noise: boolean) {
    const dx = edgeDirection(x), dy = edgeDirection(y);
    const boundary = !!(noise && (dx || dy));
    if (boundary && !(dx && except(lookup(map, adjacent(x, dx), y, ng, mode).biome))
        && !(dy && except(lookup(map, x, adjacent(y, dy), ng, mode).biome))) {
      const changed = lookup(map, x, y, ng, mode, true);
      if (!except(changed.origBiome) && !except(changed.biome)) return { ...changed, edgeNoiseIgnored: false };
    }
    return { ...lookup(map, x, y, ng, mode), edgeNoiseIgnored: boundary };
  }

  function paintFill(out: Uint32Array, layer: Layer, world: Raster, x0: number, y0: number) {
    const { bands, grid, cols, solid, ng, mode } = world;
    const { width, mapH, minX, minY } = layer;
    const column = (cell: number) => ((cell % cols) + cols) % cols;
    const own = minY * cols + column(minX);
    // A uniformly filled 3x3 neighborhood cannot be displaced to a
    // different material. This shortcut precedes vertical clipping.
    let uniform = !!solid[own] && minY > 0 && minY < 47;
    for (let y = minY - 1; uniform && y <= minY + 1; y++) {
      for (let x = minX - 1; x <= minX + 1; x++) {
        if ((grid[y * cols + column(x)] & 0xffffff) !== (grid[own] & 0xffffff)) { uniform = false; break; }
      }
    }
    if (uniform) { out.fill(solid[own]); return; }

    const col = new Uint8Array(width), edge = new Uint8Array(width);
    for (let i = 0; i < width; i++) {
      const x = x0 + i * 10;
      col[i] = column(Math.floor((x + cols * 256) / 512));
      edge[i] = +!!edgeDirection(x);
    }
    for (let j = 0; j < mapH; j++) {
      const y = y0 + j * 10, row = Math.floor((y + 7168) / 512);
      if (row < 0 || row >= 48) continue;
      const band = edgeDirection(y);
      for (let i = 0; i < width; i++) {
        let cell = row * cols + col[i];
        if (settings.enableEdgeNoise && (edge[i] || band) && !except(names[grid[cell] & 0xffffff])) {
          const { pos } = getTileOverlayBiome(bands, x0 + i * 10, y, ng, mode, true);
          cell = pos.y * cols + pos.x;
        }
        out[j * width + i] = solid[cell];
      }
    }
  }
  return { getTileOverlayBiome, paintFill };
}
