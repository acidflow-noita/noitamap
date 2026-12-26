/** Adapted from noita-telescope, copyright 2026 Lymm, MIT.
 * See ../telescope/starting-equipment/LICENSE.txt. */
import { packedTemplates } from 'virtual:noitamap-telescope-templates';
import { BIOME_COLOR_TO_NAME, BIOME_COLORS_WITH_TERRAIN, GENERATOR_CONFIG, FILL_BIOME_MATERIALS, FILL_LAYER_MATERIALS }
  from 'noita-telescope-full-pixels/generator_config.js';
import { MATERIAL_COLOR_CONVERSION, MATERIAL_WANG_COLORS } from 'noita-telescope-full-pixels/potion_config.js';
import { appSettings } from './full-settings';
import { biomePalettes } from './tile-colors';
import { createTilePainter } from './tile-overlays';
import { getBiomeAtWorldCoordinates } from './full-utils';
import { createFillColors, createFillPainter } from './fill-overlays';

export { chunkAtRasterTile, chunkRasterStart, edgeNoiseOverlayExceptions, transparentBackgroundExceptions } from './fill-overlays';
export const { materialDisplayColor, terrainFillColor, terrainFillColorForBiome, sceneMaterialFillColorForBiome } =
  /* @__PURE__ */ createFillColors(appSettings, GENERATOR_CONFIG, MATERIAL_WANG_COLORS, MATERIAL_COLOR_CONVERSION,
    FILL_LAYER_MATERIALS, FILL_BIOME_MATERIALS);
const fill = /* @__PURE__ */ createFillPainter(appSettings, BIOME_COLOR_TO_NAME, getBiomeAtWorldCoordinates);
export const { getTileOverlayBiome } = fill;

export { makeBlackTransparent, channelDistance } from './tile-colors';
export const { BIOME_BACKGROUND_COLORS, BIOME_COLOR_LOOKUP, TILE_OVERLAY_COLORS, TILE_FOREGROUND_COLORS } =
  /* @__PURE__ */ biomePalettes(packedTemplates, BIOME_COLOR_TO_NAME);
export const createTileOverlaysCheap = /* @__PURE__ */ createTilePainter(appSettings, BIOME_COLORS_WITH_TERRAIN,
  TILE_FOREGROUND_COLORS, MATERIAL_COLOR_CONVERSION, { paintFill: fill.paintFill, terrainFillColor });
