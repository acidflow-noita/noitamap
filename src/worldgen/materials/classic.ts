import columns from 'virtual:noitamap-telescope-table/default/material_data.json.columns.js';
import { materialTables, potionColors } from './lookup';

export const {
  MATERIAL_DATA, MATERIAL_WANG_COLORS, TEXTURE_COLORS,
  MATERIAL_COLOR_CONVERSION, MATERIAL_COLOR_LOOKUP,
} = materialTables(columns);
export const POTION_COLORS = /* @__PURE__ */ potionColors(MATERIAL_DATA);
