import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { compileEdgeTables, compileTerrainTables, readEngineTables } from '../build_scripts/terrain-engine-data';
import { terrainShaderBitsPlugin } from '../build_scripts/vite-terrain-shaders';
import { mineGrassIds } from '../src/telescope/terrain-shader-constants';

const root = process.cwd();
const base = resolve(root, 'lib/noita-telescope-vm/js');
const engine = resolve(base, 'engine_resolve/engine_data.js');
const edges = resolve(base, 'engine_resolve/edge_data.js');
const materials = resolve(root, 'public/assets/full_materials.json');
const source = readFileSync(engine, 'utf8');
const decals = readFileSync(edges, 'utf8');
const cells = JSON.parse(readFileSync(materials, 'utf8'));
const slash = (file: string) => file.replaceAll('\\', '/');
const tables = (text: string) => Object.fromEntries([...text.matchAll(/^export const (\w+) = (.+);$/gm)]
  .map(([, name, data]) => [name, JSON.parse(data)]));

it('resolves only the exact full-pixel engine inputs, without treating app or fork paths as data', () => {
  const plugin = terrainShaderBitsPlugin(base) as any;
  for (const [name, file] of [['engine', engine], ['edge', edges]]) {
    const id = '\0virtual:noitamap-terrain/' + name + '-tables.js';
    for (const path of [file, slash(file), file.replaceAll('/', '\\'),
      'noita-telescope-full-pixels/engine_resolve/' + name + '_data.js'])
      expect(plugin.resolveId(path)).toBe(id);
    expect(plugin.resolveId('./' + name + '_data.js', resolve(base, 'engine_resolve/field.js'))).toBe(id);
    expect(plugin.resolveId('../engine_resolve/' + name + '_data.js', resolve(base, 'gl/renderer.js'))).toBe(id);
    expect(plugin.resolveId('../../lib/noita-telescope-vm/js/engine_resolve/' + name + '_data.js',
      resolve(root, 'src/telescope/field.ts'))).toBe(id);
    expect(plugin.resolveId('./' + name + '_data.js', resolve(root, 'src/unrelated.ts'))).toBeUndefined();
    expect(plugin.resolveId(file.replace('noita-telescope-vm', 'noita-telescope'))).toBeUndefined();
    expect(plugin.resolveId(file + '?raw')).toBeUndefined();
  }
});

it('watches each asset and preserves every original row, including the reviewed native class corrections', async () => {
  const plugin = terrainShaderBitsPlugin(base) as any;
  const watched: string[] = [];
  const load = (file: string) => plugin.load.call({ addWatchFile: (path: string) => watched.push(slash(path)) }, plugin.resolveId(file));
  const engineModule = load(engine), edgeModule = load(edges);
  expect(watched).toEqual([slash(engine), slash(materials), slash(edges), slash(materials)]);
  const compiled = await import(/* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(engineModule).toString('base64'));
  const expected = tables(source);
  const hill = expected.BIOME_ENGINE.find((b: { color: number }) => b.color === 0x33e311);
  hill.supported = true;
  for (const [name, data] of Object.entries(expected)) {
    if (name !== 'WANG_PARAMS_BY_ID') expect(compiled[name]).toEqual(data);
  }
  const names = compiled.MATERIAL_NAMES_BY_ID;
  const wang = compiled.WANG_PARAMS_BY_ID;
  expect(wang).toHaveLength(names.length);
  for (const { id, wang_noise_percent, wang_curvature, wang_noise_type } of cells)
    expect(wang[names.indexOf(id)].map(Math.fround), id).toEqual([wang_noise_percent, wang_curvature, wang_noise_type].map(Math.fround));
  expect(wang[names.indexOf('wood_static_vertical')].map(Math.fround)).toEqual(wang[names.indexOf('wood_static')].map(Math.fround));
  const values = tables(decals);
  const types = values.MATERIAL_TYPE_BY_NAME;
  values.MATERIAL_TYPE_KEYS.push('static-liquid', 'sand-never-box2d');
  for (const item of cells) {
    if (![1, 2, 3].includes(types[item.id])) continue;
    if (item.liquid_static || item.liquid_sticks_to_ceiling) types[item.id] = item.liquid_sand ? 1 : 7;
    else if (item.liquid_sand && item.liquid_sand_never_box2d) types[item.id] = 8;
  }
  expect(tables(edgeModule)).toEqual(values);
  expect(edgeModule).not.toContain('GENERATED');
  expect(mineGrassIds(expected.BIOME_ENGINE, expected.MATERIAL_NAMES_BY_ID)).toEqual(
    mineGrassIds(compiled.BIOME_ENGINE, compiled.MATERIAL_NAMES_BY_ID));
});

it('rejects unsupported table syntax, unsafe keys, invalid rectangles, material indices and permutations', () => {
  const compile = (text: string) => compileEdgeTables(text, cells);
  for (const invalid of [decals + '\nrun();', decals + '\nexport const EDGE_IMAGES = [];',
    decals.replace(/^export const EDGE_IMAGES = .*;$/m, ''),
    decals.replace('EDGE_ENTRIES_BY_MATERIAL = {', 'EDGE_ENTRIES_BY_MATERIAL = {"__proto__":{},'),
    decals.replace(/^export const EDGE_IMAGES = .*;$/m, 'export const EDGE_IMAGES = [[0,0,65535,1,0,360,0]];'),
    decals.replace(/^export const EDGE_IMAGES = .*;$/m, 'export const EDGE_IMAGES = [1e999];'),
    decals.replace(/^export const EDGE_ENTRIES_BY_MATERIAL = .*;$/m,
      'export const EDGE_ENTRIES_BY_MATERIAL = {"air":[[1,1,0,0,0,0,[9999]]]};')])
    expect(() => compile(invalid)).toThrow();
  expect(() => compileTerrainTables(source.replace(/^export const PERM_CUSTOM = .*;$/m,
    'export const PERM_CUSTOM = [1];'))).toThrow(/permutation/);
  expect(() => readEngineTables(source.replace(/^export const MATERIAL_FLAT_ALPHA_BY_ID = .*;$/m,
    'export const MATERIAL_FLAT_ALPHA_BY_ID = [0];'))).toThrow(/dimensions/);
  expect(() => mineGrassIds([], [])).toThrow(/mine grass/);
});

it('invalidates the compiled module when a well-formed data input changes', () => {
  const previous = compileTerrainTables(source);
  const modified = source.replace('"spark_electric"', '"fixture-electric"');
  expect(compileTerrainTables(modified)).toContain('"fixture-electric"');
  expect(compileTerrainTables(source)).toBe(previous);
});
