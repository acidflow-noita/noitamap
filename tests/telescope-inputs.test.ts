import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { telescopeInputsPlugin, telescopeTemplateIndex } from '../build_scripts/vite-telescope-inputs';
import { createRuntimeAssetInputs } from '../build_scripts/vite-data-archives';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { preparedTemplate } from '../src/telescope/template-inputs';
import { biomePalettes } from '../src/worldgen/tile-colors';
import { telescopePathToZipPath } from '../src/telescope/telescope-asset-paths';
import type { RuntimeAssetIndex } from '../build_scripts/runtime-assets';

const root = resolve(import.meta.dirname, '..');
const forks = ['noita-telescope', 'noita-telescope-vm'].map(name => resolve(root, 'lib', name, 'js'));
const page = (file: string) => ({ file, revision: file, bytes: 500 });
const templates = vi.hoisted(() => ({ default: {}, packedTemplates: {}, wangPage: null }));
vi.mock('virtual:noitamap-telescope-templates', () => templates);
vi.mock('../src/data-archive', () => ({}));
vi.mock('../src/telescope/zip-extraction-shim', () => ({}));

it('preserves template page ranges and main-first lookup without the full game index', () => {
  const main: RuntimeAssetIndex = {
    version: 1, pages: [page('other'), page('wang'), page('maps')],
    entries: { 'data/items.png': [0, 0, 5], 'data/wang_tiles/mine.png': [1, 42, 51],
      'data/biome_impl/biome_map.png': [2, 55, 65], 'data/biome_impl/biome_map_background.png': [2, 200, 10],
      'data/biome_impl/a_room.png': [0, 0, 21] },
  };
  const wang: RuntimeAssetIndex = {
    version: 1, pages: [page('duplicate'), page('other'), page('wang')],
    entries: { 'mine.png': [0, 1, 2], 'static/watchtower_fg.png': [1, 11, 20],
      'extra_layers/mine.png': [2, 90, 23] },
  };
  const result = telescopeTemplateIndex(main, wang);
  expect(result.pages).toEqual([main.pages[1], main.pages[2], wang.pages[1]]);
  expect(result.entries).toEqual({
    'data/wang_tiles/mine.png': [0, 42, 51], 'data/biome_impl/biome_map.png': [1, 55, 65],
    'data/biome_impl/biome_map_background.png': [1, 200, 10],
    'data/wang_tiles/static/watchtower_fg.png': [2, 11, 20],
    'data/wang_tiles/extra_layers/mine.png': [0, 90, 23],
  });
});

const inputs = createRuntimeAssetInputs(root);

it.each(forks)('restores each startup PNG byte in %s and makes the entrance synchronous despite unavailable downloads', async dir => {
  const plugin = telescopeInputsPlugin(root, forks, inputs);
  const [module, { assets }, originalPng, originalOverlay] = await Promise.all([
    (plugin.load as any).handler.call({ addWatchFile() {} }, '\0virtual:noitamap-telescope-templates'),
    inputs.read(), readFile(resolve(dir, 'png_sanitizer.js'), 'utf8'), readFile(resolve(dir, 'biome_hacks.js'), 'utf8'),
  ]);
  const index = new Function(module.replaceAll('export const', 'const').replace('export default', 'const index =') +
    '\nreturn { index, packedTemplates };')();
  Object.assign(templates.packedTemplates, index.packedTemplates);
  const original = async (url: string) => {
    const path = telescopePathToZipPath(url);
    const entry = index.index.entries[path];
    if (!entry) {
      expect(path).toBe('data/biome_impl/biome_map_nightmare.png');
      return new Blob([Uint8Array.from(await readFile(resolve(dir, '../data/biome_maps/biome_map_nightmare.png')))]);
    }
    const [page, at, size] = entry;
    return new Blob([Uint8Array.from(assets.get(index.index.pages[page].file)!.subarray(at, at + size))]);
  };
  const file = resolve(dir, 'png_sanitizer.js');
  const transformed = (plugin.transform as any).handler(originalPng, file).code;
  const [plain, optimized, overlay] = await Promise.all([
    browserTelescopeSource(originalPng, file), browserTelescopeSource(transformed, file),
    browserTelescopeSource(originalOverlay, resolve(dir, 'biome_hacks.js')),
  ]);
  const make = (code: string, get: typeof original) => new Function(
    'loadUpng', 'getFromZipFirst', 'preparedTemplate', 'createImageBitmap', 'preparedWang',
    code.slice(code.indexOf('async function loadPNG('), code.indexOf('\nexport {')) + '\nreturn loadPNG;',
  )(async () => createRequire(import.meta.url)('upng-js'), get, preparedTemplate, async () => 'bitmap', () => undefined);
  const stalled = vi.fn(() => new Promise<Blob>(() => {}));
  const failed = vi.fn(async () => { throw Error('offline'); });
  const read = make(plain.code, original), fast = make(optimized.code, stalled);
  const entrance = '../data/wang_tiles/extra_layers/coalmine.png';
  const mine = new Function('preparedTemplate', 'loadPNG', overlay.code.replace(/^import .*$/gm, '')
    .split('\nexport {')[0] + '\nreturn mineOverlay();')(preparedTemplate, failed);
  expect(mine).toBeDefined();
  for (const path of Object.keys(index.packedTemplates)) {
    const url = '../' + path.replace('biome_impl', 'biome_maps');
    const expected = await read(url, { bitmap: false });
    const restored = url === entrance ? mine : await fast(url, { bitmap: false });
    expect(restored).toStrictEqual(expected);
    restored.data.fill(0);
    expect(await make(optimized.code, failed)(url, { bitmap: false })).toStrictEqual(expected);
  }
  expect(Object.keys(index.packedTemplates)).toHaveLength(6);
  expect(stalled).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  const config = (await readFile(resolve(dir, 'generator_config.js'), 'utf8')).replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const names = new Function(config + '\nreturn BIOME_COLOR_TO_NAME;')();
  const images = await readFile(resolve(dir, 'image_processing.js'), 'utf8');
  const legacy = images.match(/async function createBiomeColorLookup\([\s\S]*?\n\}/)![0];
  const lookup = new Function('loadPNG', 'BIOME_COLOR_TO_NAME', legacy + '\nreturn createBiomeColorLookup;')(
    (url: string) => read(url, { bitmap: false }), names);
  const [bg, base] = await lookup('../data/biome_maps/biome_map_background.png');
  const [fg, terrain] = await lookup('../data/biome_maps/biome_map_foreground.png');
  expect(biomePalettes(index.packedTemplates, names)).toStrictEqual({
    BIOME_BACKGROUND_COLORS: bg, BIOME_COLOR_LOOKUP: base, TILE_OVERLAY_COLORS: fg, TILE_FOREGROUND_COLORS: terrain,
  });
  // Explicit bitmap consumers still receive the decoded original.
  expect((await make(optimized.code, original)(entrance)).bitmap).toBe('bitmap');
});

function fixture(entries: RuntimeAssetIndex['entries'] = {}) {
  const index = Buffer.from(JSON.stringify({ version: 1, pages: [page('table')], entries }));
  const assets = new Map([['index', index], ['table', Buffer.from('xx{"override":true}yy')]]);
  const plugin = telescopeInputsPlugin(root, forks, {
    invalidate() {},
    async read() { return { assets, manifests: { main: page('index'), wang_tiles: page('index') }, archiveRevisions: {}, warmPages: [] }; },
  });
  const transform = (plugin.transform as any).handler;
  const load = (plugin.load as any).handler;
  const api = { addWatchFile: vi.fn() };
  const read = async (id: string): Promise<any> => {
    const body = await load.call(api, '\0' + id);
    const alias = body.match(/from "([^"]+)"/);
    if (alias) return read(alias[1]);
    return JSON.parse(JSON.parse(body.slice('export default '.length, -1)));
  };
  return { transform, read };
}

it.each(['wand_config.js', 'potion_config.js', 'wobble_flags.js'])(
  'keeps the original table values, lookup order and fork selection in %s', async name => {
    const files = await Promise.all(forks.map(dir => readFile(resolve(dir, name), 'utf8')));
    const table = files[0].match(/await fetchSafeJson\('\.\.\/data\/(.+?)'\)/)![1];
    const standard = fixture();
    const archived = fixture({ ['data/' + table]: [0, 2, 17] });
    for (const [i, source] of files.entries()) {
      const id = resolve(forks[i], name);
      const out = standard.transform(source, id);
      const input = out.code.match(/^import startupTable from "([^"]+)"/)[1];
      expect(out.code).not.toContain('await fetchSafeJson(');
      expect(out.code).not.toContain('import { fetchSafeJson }');
      const full = i === 1 && name !== 'wand_config.js';
      const path = resolve(root, full ? 'lib/noita-telescope-vm/data' : 'public/data', table);
      const expected = JSON.parse(await readFile(path, 'utf8'));
      expect(await standard.read(input)).toEqual(expected);
      expect(await archived.read(input)).toEqual(full ? expected : { override: true });
      expect(standard.transform(source, resolve(root, name))).toBeUndefined();
      expect(() => standard.transform(source.replace('await fetchSafeJson', 'changed'), id)).toThrow('Review changed table');
    }
  });
