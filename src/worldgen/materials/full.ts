import columns from 'virtual:noitamap-telescope-table/full/material_data.json.columns.js';
import { indexMaterials, materialTables, potionColors } from './lookup';

export const {
  MATERIAL_DATA, MATERIAL_WANG_COLORS, TEXTURE_COLORS,
  MATERIAL_COLOR_CONVERSION, MATERIAL_COLOR_LOOKUP,
} = materialTables(columns);
export const POTION_COLORS = /* @__PURE__ */ potionColors(MATERIAL_DATA);
export const MATERIAL_BY_NAME = /* @__PURE__ */ indexMaterials(MATERIAL_DATA);
