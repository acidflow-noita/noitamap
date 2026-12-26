import source from 'virtual:noitamap-telescope-table/full/biome_flags.json.js';
import { createBiomeFlags } from './biome-flags';

export const { BIOME_FLAGS, biomeEdgeNoiseFlag, byColor } = /* @__PURE__ */ createBiomeFlags(source);
