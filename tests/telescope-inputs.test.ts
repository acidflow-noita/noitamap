import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { telescopeInputsPlugin, telescopeTemplateIndex } from '../build_scripts/vite-telescope-inputs';
import type { RuntimeAssetIndex } from '../build_scripts/runtime-assets';

const root = resolve(import.meta.dirname, '..');
const forks = ['noita-telescope', 'noita-telescope-vm'].map(name => resolve(root, 'lib', name, 'js'));
const page = (file: string) => ({ file, revision: file, bytes: 500 });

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

function fixture(entries: RuntimeAssetIndex['entries'] = {}) {
  const index = Buffer.from(JSON.stringify({ version: 1, pages: [page('table')], entries }));
  const assets = new Map([['index', index], ['table', Buffer.from('xx{"override":true}yy')]]);
  const plugin = telescopeInputsPlugin(root, forks, {
    invalidate() {},
    async read() { return { assets, manifests: { main: page('index'), wang_tiles: page('index') }, archiveRevisions: {} }; },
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
      const full = i === 1 && name !== 'wand_config.js';
      const path = resolve(root, full ? 'lib/noita-telescope-vm/data' : 'public/data', table);
      const expected = JSON.parse(await readFile(path, 'utf8'));
      expect(await standard.read(input)).toEqual(expected);
      expect(await archived.read(input)).toEqual(full ? expected : { override: true });
      expect(standard.transform(source, resolve(root, name))).toBeUndefined();
      expect(() => standard.transform(source.replace('await fetchSafeJson', 'changed'), id)).toThrow('Review changed table');
    }
  });
