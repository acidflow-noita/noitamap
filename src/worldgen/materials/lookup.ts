/*! Adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm, MIT. See ../wands/LICENSE.txt. */
type Material = {
  name: string; parent: string | null; tags: string; type: string | null;
  wang: string; color: string; texture: string | null; texture_color: string;
};
type Optional = (string | null)[];
type Columns = [string[], Optional, string[], Optional, string[], string[], Optional, string[]];

// Only the serialized input is shared. The two scanners receive their own
// material records and mutable color tables, including extra fields in a
// future table that the build step leaves in the original row format.
function decode(input: string): Material[] {
  const values: Material[] | Columns = JSON.parse(input);
  if (!Array.isArray(values[0])) return values as Material[];
  const [names, parents, tags, types, wang, colors, textures, tints] = values as Columns;
  const records = new Array<Material>(names.length);
  for (let i = 0; i < names.length; i++) {
    records[i] = { name: names[i], parent: parents[i], tags: tags[i], type: types[i],
      wang: wang[i], color: colors[i], texture: textures[i], texture_color: tints[i] };
  }
  return records;
}

export function materialTables(input: string) {
  const MATERIAL_DATA = decode(input);
  const MATERIAL_WANG_COLORS: Record<string, string> = {};
  const TEXTURE_COLORS: Record<string, string> = {};
  const MATERIAL_COLOR_CONVERSION: Record<number, number> = {};
  const MATERIAL_COLOR_LOOKUP: Record<string, string> = {};
  for (const material of MATERIAL_DATA) {
    const name = material.name;
    if (name === '__proto__') throw Error('Invalid material name');
    MATERIAL_WANG_COLORS[name] = material.wang;
    TEXTURE_COLORS[name] = material.texture_color;
  }
  // Duplicate names keep the original key position and the last colors.
  // Resolve duplicate RGBs in that order, after the name table is complete.
  for (const name of Object.keys(MATERIAL_WANG_COLORS)) {
    const wang = MATERIAL_WANG_COLORS[name];
    MATERIAL_COLOR_CONVERSION[parseInt(wang, 16) & 0xffffff] = parseInt(TEXTURE_COLORS[name], 16) & 0xffffff;
    MATERIAL_COLOR_LOOKUP[wang.slice(2).toLowerCase()] = name;
  }
  return { MATERIAL_DATA, MATERIAL_WANG_COLORS, TEXTURE_COLORS, MATERIAL_COLOR_CONVERSION, MATERIAL_COLOR_LOOKUP };
}

// The scanner and painter use neither optional index. Keep the original
// material objects in the full fork's by-name map for other consumers.
export function indexMaterials(records: Material[]) {
  const result = new Map<string, Material>();
  for (const material of records) result.set(material.name, material);
  return result;
}
export function potionColors(records: Material[]) {
  const result: Record<string, string> = {};
  for (const material of records) result[material.name] = material.color;
  return result;
}
