import { BIOME_COLOR_TO_NAME } from 'noita-telescope-full-pixels/generator_config.js';
import { createBiomeLookup } from './biome-lookup';
import { byColor } from './full-flags';

export * from './generation-utils';
export const { bandBiomeMap, getBiomeAtWorldCoordinates, getResolvedBiome } =
  /* @__PURE__ */ createBiomeLookup(true, BIOME_COLOR_TO_NAME, byColor);
