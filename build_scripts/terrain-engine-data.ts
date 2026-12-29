/**
 * Compile the generated terrain tables as data. The source tables come from
 * noita-telescope-vm (MIT, copyright 2026 Lymm, see THIRD_PARTY_LICENSES.md).
 * No generator JavaScript is evaluated or copied into the browser module.
 */
const tables = [
  'MATERIAL_NAMES_BY_ID', 'WANG_COLOR_TO_ID', 'WANG_PARAMS_BY_ID',
  'MATERIAL_FLAT_RGB_BY_ID', 'MATERIAL_FLAT_ALPHA_BY_ID',
  'SPAWN_COLORS_BY_BIOME', 'BIOME_ENGINE', 'PERM_CLASSIC', 'PERM_CUSTOM',
];

type Value = null | boolean | number | string | Value[] | { [field: string]: Value };

// Biome rows contain many repeated bands and topology records. Emit a short
// constructor per ordered field list plus factories for recurring subtrees.
// Sharing the objects themselves would alias mutable rows between biomes.
function compileRecords(rows: Value[]): string {
  const counts = new Map<string, number>();
  function count(value: Value) {
    if (value === null || typeof value !== 'object') return;
    const key = JSON.stringify(value);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    Object.values(value).forEach(count);
  }
  count(rows);

  const shapes = new Map<string, string>();
  const factories = new Map<string, string>();
  const helpers: string[] = [];
  function emit(value: Value): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    const key = JSON.stringify(value);
    const factory = factories.get(key);
    if (factory) return factory;
    let body: string;
    if (Array.isArray(value)) {
      body = '[' + value.map(emit).join(',') + ']';
    } else {
      const fields = Object.keys(value);
      const shape = JSON.stringify(fields);
      let name = shapes.get(shape);
      if (!name) {
        name = 'r' + shapes.size;
        shapes.set(shape, name);
        const args = fields.map((_, i) => 'p' + i);
        const members = fields.map((field, i) => JSON.stringify(field) + ':' + args[i]);
        helpers.push(`function ${name}(${args}){return {${members}}}`);
      }
      body = name + '(' + Object.values(value).map(emit).join(',') + ')';
    }
    // Small tuples cost more to declare and call than to inline.
    if (body.length <= 36 || counts.get(key) === 1) return body;
    const call = 'f' + factories.size + '()';
    helpers.push(`function ${call}{return ${body}}`);
    factories.set(key, call);
    return call;
  }
  const result = emit(rows);
  // One removable initializer per export. Some workers only read permutations.
  return `/* @__PURE__ */(()=>{${helpers.join('\n')} return ${result}})()`;
}

const edges = ['EDGE_ATLAS_WIDTH', 'EDGE_ATLAS_HEIGHT', 'MATERIAL_TYPE_KEYS',
  'EDGE_IMAGES', 'EDGE_ENTRIES_BY_MATERIAL', 'MATERIAL_TYPE_BY_NAME'];

/** Accept only the named, literal JSON exports. Never evaluate the pinned
 * modules, copy source statements or allow prototype-bearing literal keys. */
function readTables(source: string, names: string[]) {
  const remaining = new Set(names);
  const values: Record<string, Value> = Object.create(null);
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('//')) continue;
    const match = /^export const ([A-Z_]+) = (.+);$/.exec(line);
    if (!match || !remaining.delete(match[1])) throw Error('Review changed terrain table exports');
    const [, name, data] = match;
    values[name] = JSON.parse(data, (field, value) => {
      if (field === '__proto__' || (typeof value === 'number' && (!Number.isFinite(value) || Object.is(value, -0))))
        throw Error(`Unsupported terrain table value in ${name}`);
      return value;
    });
  }
  if (remaining.size) throw Error('Missing terrain tables: ' + [...remaining].join(', '));
  return values;
}

function integer(n: Value, high: number) {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= high;
}

type EngineTables = Record<string, Value[]> & {
  MATERIAL_NAMES_BY_ID: string[];
  BIOME_ENGINE: { color: number }[];
};

export function readEngineTables(source: string): EngineTables {
  const input = readTables(source, tables);
  for (const [name, rows] of Object.entries(input))
    if (!Array.isArray(rows) || !rows.length) throw Error('Empty terrain table ' + name);
  const rows = input as EngineTables, count = rows.MATERIAL_NAMES_BY_ID.length;
  if (count > 512 || !rows.MATERIAL_NAMES_BY_ID.every(name => typeof name === 'string') ||
      rows.BIOME_ENGINE.length > 256 || !rows.BIOME_ENGINE.every(b => b && integer(b.color, 0xffffff)) ||
      rows.WANG_PARAMS_BY_ID.length !== count || rows.MATERIAL_FLAT_RGB_BY_ID.length !== count ||
      rows.MATERIAL_FLAT_ALPHA_BY_ID.length !== count)
    throw Error('Invalid terrain material or biome table dimensions');
  for (const perm of [rows.PERM_CLASSIC, rows.PERM_CUSTOM])
    if (perm.length !== 256 || new Set(perm).size !== 256 || !perm.every(n => integer(n, 255)))
      throw Error('Invalid terrain noise permutation');
  return rows;
}

/** The exported lattice has default parameters for some CellDataChild
 * materials. Match the resolved catalogue by name, including inherited
 * settings, before any JS, WASM or GPU path consumes the table. */
function resolveWangParameters(engine: EngineTables, source: string) {
  type Material = { id: string; wang_noise_percent: number; wang_curvature: number; wang_noise_type: number };
  const materials: Material[] = JSON.parse(source);
  const byName = new Map(materials.map(row => [row.id, row]));
  if (byName.size !== materials.length) throw Error('Duplicate terrain material name');
  return engine.MATERIAL_NAMES_BY_ID.map((id, i) => {
    const cell = byName.get(id);
    if (!cell || !Number.isFinite(cell.wang_noise_percent) || !Number.isFinite(cell.wang_curvature) ||
        !integer(cell.wang_noise_type, 2)) throw Error('Invalid terrain parameters for ' + id);
    const resolved = [cell.wang_noise_percent, cell.wang_curvature, cell.wang_noise_type];
    // Keep the original short decimal spelling when the float32 value agrees.
    const old = engine.WANG_PARAMS_BY_ID[i];
    return Array.isArray(old) && old.length === 3 &&
      old.every((v, k) => typeof v === 'number' && Math.fround(v) === Math.fround(resolved[k])) ? old : resolved;
  });
}

// The page and several worker graphs ask for the same immutable inputs.
// A changed file always recompiles, including in watch mode.
let previous: { source: string; materials?: string; code: string } | undefined;
export function compileTerrainTables(source: string, materials?: string): string {
  if (previous?.source === source && previous.materials === materials) return previous.code;
  const output = [];
  const engine = readEngineTables(source);
  if (materials !== undefined) engine.WANG_PARAMS_BY_ID = resolveWangParameters(engine, materials);
  for (const [name, rows] of Object.entries(engine)) {
    const code = name === 'BIOME_ENGINE' || name === 'SPAWN_COLORS_BY_BIOME'
      ? compileRecords(rows) : JSON.stringify(rows);
    output.push(`export const ${name} = ${code};`);
  }
  previous = { source, materials, code: output.join('\n') };
  return previous.code;
}

type EdgeMaterial = {
  id: string; liquid_static: boolean; liquid_sand: boolean;
  liquid_sticks_to_ceiling: number; liquid_sand_never_box2d: boolean;
};

function record(value: Value): value is Record<string, Value> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Both native painters age a fresh cell before comparing edge types.
 * Settled sand shares the static class, static liquids and loose sand
 * each have their own class. Keep all image and material indices intact. */
export function compileEdgeTables(source: string, materials: EdgeMaterial[]) {
  const rows = readTables(source, edges);
  const { EDGE_ATLAS_WIDTH: width, EDGE_ATLAS_HEIGHT: height, EDGE_IMAGES: images,
    MATERIAL_TYPE_KEYS: keys, MATERIAL_TYPE_BY_NAME: types, EDGE_ENTRIES_BY_MATERIAL: entries } = rows;
  if (typeof width !== 'number' || typeof height !== 'number' ||
      !integer(width, 65535) || !integer(height, 65535) || !width || !height ||
      !Array.isArray(images) || !images.length || !record(types) || !record(entries) ||
      !Array.isArray(keys) || JSON.stringify(keys) !== '["air","static","sand","liquid","solid","gas","fire"]')
    throw Error('Review changed terrain edge tables');
  for (const image of images) {
    if (!Array.isArray(image) || image.length !== 7 || !image.every(n => typeof n === 'number'))
      throw Error('Invalid terrain edge image');
    const [x, y, w, h, min, max, flags] = image as number[];
    if (!integer(x, width) || !integer(y, height) || !integer(w, width - x) || !integer(h, height - y) ||
        !w || !h || min < 0 || min > 360 || max < 0 || max > 360 || !integer(flags, 7))
      throw Error('Invalid terrain edge image bounds');
  }
  for (const [name, definitions] of Object.entries(entries)) {
    if (!Object.hasOwn(types, name) || !Array.isArray(definitions)) throw Error('Invalid terrain edge material');
    for (const row of definitions) {
      if (!Array.isArray(row) || row.length !== 7 || !integer(row[0], 3) || typeof row[1] !== 'number' ||
          row[1] < 0 || row[1] > 1 || !integer(row[2], 1) || !integer(row[3], 1) || !integer(row[4], 1) ||
          !integer(row[5], 0xffffffff) || !Array.isArray(row[6]) || !row[6].every(n => integer(n, images.length - 1)))
        throw Error('Invalid terrain edge definition');
    }
  }
  const byName = new Map(materials.map(m => [m.id, m]));
  const staticLiquid = keys.push('static-liquid') - 1;
  const looseSand = keys.push('sand-never-box2d') - 1;
  for (const [name, type] of Object.entries(types)) {
    if (typeof type !== 'number' || !integer(type, 6)) throw Error('Invalid terrain edge class');
    if (type < 1 || type > 3) continue;
    const cell = byName.get(name);
    if (!cell) throw Error('Missing material properties for ' + name);
    if (cell.liquid_static || cell.liquid_sticks_to_ceiling) types[name] = cell.liquid_sand ? 1 : staticLiquid;
    else if (cell.liquid_sand && cell.liquid_sand_never_box2d) types[name] = looseSand;
  }
  return Object.entries(rows).map(([name, data]) => `export const ${name} = ${JSON.stringify(data)};`).join('\n');
}
