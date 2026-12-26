import source from 'virtual:noitamap-telescope-table/default/biome_flags.json.js';
import { createBiomeFlags } from './biome-flags';

export const { BIOME_FLAGS, biomeEdgeNoiseFlag, byColor } = /* @__PURE__ */ createBiomeFlags(source);
