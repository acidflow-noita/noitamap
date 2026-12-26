import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { packMaterials } from '../build_scripts/pack-materials';
import { telescopeInputsPlugin } from '../build_scripts/vite-telescope-inputs';
import { workerChunks } from '../build_scripts/vite-worker-chunks';
import { indexMaterials, materialTables, potionColors } from '../src/worldgen/materials/lookup';

const root = process.cwd();
const forks = ['noita-telescope', 'noita-telescope-vm'].map(f => resolve(root, 'lib', f, 'js'));
const ids = ['default', 'full'].map(f => 'virtual:noitamap-telescope-table/' + f + '/material_data.json.columns.js');
type Row = ReturnType<typeof materialTables>['MATERIAL_DATA'][number];
const data = ['public/data', 'lib/noita-telescope-vm/data'].map(dir =>
  JSON.parse(readFileSync(resolve(root, dir, 'material_data.json'), 'utf8')) as Row[]);

function plugin(archive?: string) {
  const descriptor = (file: string) => ({ file, revision: file, bytes: 1 });
  const entries = archive ? { 'data/material_data.json': [0, 2, Buffer.byteLength(archive)] } : {};
  const index = Buffer.from(JSON.stringify({ version: 1, pages: [descriptor('rows')], entries }));
  const assets = new Map([['index', index], ['rows', Buffer.from('xx' + (archive || '') + 'yy')]]);
  return telescopeInputsPlugin(root, forks, {
    invalidate() {},
    async read() {
      return { assets, manifests: { main: descriptor('index'), wang_tiles: descriptor('index') },
        archiveRevisions: {}, warmPages: [] };
    },
  });
}
async function load(index: number, archive?: string) {
  const source = plugin(archive);
  const emit = (id: string) => (source.load as any).handler.call({ addWatchFile() {} }, '\0' + id);
  let body = await emit(ids[index]);
  const alias = body.match(/^export \{ default \} from "([^"]+)";$/);
  if (alias) {
    assert.equal(index, 1);
    assert.equal(alias[1], ids[0]);
    body = await emit(alias[1]);
  }
  const packed: string = JSON.parse(body.slice('export default '.length, -1));
  return { packed, table: materialTables(packed), shared: !!alias };
}

function compare(index: number, records: Row[], actual: ReturnType<typeof materialTables>) {
  const source = readFileSync(resolve(forks[index], 'potion_config.js'), 'utf8');
  const start = source.indexOf('export const MATERIAL_DATA');
  const end = source.indexOf('export const POWDER_MATERIALS_STANDARD', start);
  assert(start >= 0 && end > start);
  const lookup = source.slice(start, end).replaceAll('export ', '')
    .replace("await fetchSafeJson('../data/material_data.json')", 'records');
  const result = {
    ...actual, POTION_COLORS: potionColors(actual.MATERIAL_DATA),
    ...(index ? { MATERIAL_BY_NAME: indexMaterials(actual.MATERIAL_DATA) } : {}),
  };
  const expected = new Function('records', lookup + '\nreturn { ' + Object.keys(result).join(',') + ' };')(records);
  assert.deepEqual(result, expected);
  assert.equal(JSON.stringify(result), JSON.stringify(expected));
  if (result.MATERIAL_BY_NAME) {
    assert.deepEqual([...result.MATERIAL_BY_NAME], [...expected.MATERIAL_BY_NAME]);
    for (const [name, row] of result.MATERIAL_BY_NAME)
      assert.equal(row, actual.MATERIAL_DATA.filter(entry => entry.name === name).at(-1));
  }
}

it.each([0, 1])('matches every material and palette entry in scanner %i', async index => {
  const { table, packed } = await load(index);
  compare(index, data[index], table);
  expect(packed.length).toBeLessThan(JSON.stringify(data[index]).length);
  expect(table.MATERIAL_WANG_COLORS.rock_box2d).toBe('FF2D2DAC');
  expect(table.MATERIAL_COLOR_LOOKUP.a1f18c).toBe('magic_liquid_hp_regeneration_unstable');
  expect(table.MATERIAL_COLOR_LOOKUP['2e2dff']).toBeUndefined();
  expect(table.MATERIAL_DATA.some(m => m.texture === '')).toBe(true);
  expect(table.MATERIAL_DATA.some(m => m.texture === null)).toBe(true);
});

it('shares only the serialized input and honors archive and full-fork overrides', async () => {
  const same = JSON.stringify(data[1], null, 1);
  const left = await load(0, same), right = await load(1, same);
  expect(right.shared).toBe(true);
  assert.equal(left.packed, right.packed);
  assert.notEqual(left.table.MATERIAL_DATA[0], right.table.MATERIAL_DATA[0]);
  left.table.MATERIAL_DATA[0].name = 'local';
  left.table.MATERIAL_WANG_COLORS.air = 'local';
  compare(1, data[1], right.table);
  const altered = [
    { ...data[0][0], name: '2', wang: 'ff00ff00' },
    { ...data[0][1], name: '1', wang: 'ff00ff00' },
    { ...data[0][2], name: '2', wang: '9900ff00' },
  ];
  const json = JSON.stringify(altered);
  compare(0, altered, (await load(0, json)).table);
  const full = await load(1, json);
  expect(full.shared).toBe(false);
  compare(1, data[1], full.table);
});

it('retains new or reordered metadata and rejects unsafe lookup names', () => {
  const source = [{ ...data[0][0], future: { kind: 'new' } }, data[0][1]];
  const json = JSON.stringify(source);
  assert.equal(packMaterials(json), json);
  compare(0, source, materialTables(packMaterials(json)));
  const reordered = JSON.stringify([{ ...Object.fromEntries(Object.entries(data[0][0]).reverse()) }]);
  assert.equal(packMaterials(reordered), reordered);
  expect(materialTables(packMaterials('[]')).MATERIAL_DATA).toEqual([]);
  const invalid = JSON.stringify([{ ...data[0][0], name: '__proto__' }]);
  expect(() => materialTables(packMaterials(invalid))).toThrow('Invalid material name');
});

it('resolves reviewed relative and alias imports and limits the scene worker to its color conversion', () => {
  const resolveInput = plugin().resolveId as any;
  for (const [i, dir] of forks.entries()) {
    const id = resolveInput((i ? 'noita-telescope-full-pixels' : 'noita-telescope') + '/potion_config.js');
    expect(id).toContain('/worldgen/materials/' + (i ? 'full' : 'classic') + '.ts');
    expect(resolveInput('./potion_config.js', resolve(dir, 'utils.js'))).toBe(id);
    expect(resolveInput('../potion_config.js', resolve(dir, 'gl', 'material_atlas.js'))).toBe(id);
    expect(resolveInput(ids[i])).toBe('\0' + ids[i]);
  }
  expect(resolveInput('./potion_config.js', resolve(root, 'custom', 'utils.js'))).toBeUndefined();
  const worker = workerChunks(root) as any;
  worker.options({ input: resolve(root, 'src/telescope/scene-art-worker.ts') });
  const colors = worker.load(worker.resolveId('virtual:noitamap-worker/paint-colors'));
  expect(colors).toContain('export { MATERIAL_COLOR_CONVERSION }');
  expect(colors).not.toContain('MATERIAL_BY_NAME');
});
