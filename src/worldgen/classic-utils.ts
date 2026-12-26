import { BIOME_COLOR_TO_NAME } from 'noita-telescope/generator_config.js';
import { createBiomeLookup } from './biome-lookup';
import { byColor } from './classic-flags';

export * from './generation-utils';
export const { bandBiomeMap, getBiomeAtWorldCoordinates, getResolvedBiome } =
  /* @__PURE__ */ createBiomeLookup(false, BIOME_COLOR_TO_NAME, byColor);
