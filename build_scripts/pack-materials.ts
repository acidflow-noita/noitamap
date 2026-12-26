// Group the repeated tag lists and colors for compression. The runtime
// reconstructs each row in this exact order. Unknown fields and reordered
// records retain their original JSON so no metadata can be discarded.
const fields = ['name', 'parent', 'tags', 'type', 'wang', 'color', 'texture', 'texture_color'];

export function packMaterials(json: string): string {
  const rows: unknown = JSON.parse(json);
  if (!Array.isArray(rows) || !rows.length) return json;
  for (const row of rows) {
    if (!row || typeof row !== 'object') return json;
    const keys = Object.keys(row);
    if (keys.length !== fields.length || keys.some((key, i) => key !== fields[i])) return json;
  }
  return JSON.stringify(fields.map(key => rows.map(row => row[key])));
}
