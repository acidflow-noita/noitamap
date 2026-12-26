/** Adapted from noita-telescope, copyright 2026 Lymm, MIT.
 * See ../telescope/starting-equipment/LICENSE.txt. */
import { packedTemplates } from 'virtual:noitamap-telescope-templates';
import { BIOME_COLOR_TO_NAME, BIOME_COLORS_WITH_TILES }
  from 'noita-telescope/generator_config.js';
import { MATERIAL_COLOR_CONVERSION } from 'noita-telescope/potion_config.js';
import { appSettings } from './classic-settings';
import { biomePalettes } from './tile-colors';
import { createTilePainter } from './tile-overlays';

export { makeBlackTransparent } from './tile-colors';
export const { BIOME_BACKGROUND_COLORS, BIOME_COLOR_LOOKUP, TILE_OVERLAY_COLORS, TILE_FOREGROUND_COLORS } =
  /* @__PURE__ */ biomePalettes(packedTemplates, BIOME_COLOR_TO_NAME);
export const createTileOverlaysCheap = /* @__PURE__ */ createTilePainter(appSettings, BIOME_COLORS_WITH_TILES,
  TILE_FOREGROUND_COLORS, MATERIAL_COLOR_CONVERSION);
