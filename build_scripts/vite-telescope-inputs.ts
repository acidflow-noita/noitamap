import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { normalizePath, type Plugin } from 'vite';
import type { RuntimeAssetIndex } from './runtime-assets.ts';
import type { createRuntimeAssetInputs } from './vite-data-archives.ts';

/** Copy only the existing byte ranges and their content-addressed page descriptors.
 * Keep all offsets, archive priority, validation and browser cache keys intact. */
export function telescopeTemplateIndex(main: RuntimeAssetIndex, wang: RuntimeAssetIndex): RuntimeAssetIndex {
  const index: RuntimeAssetIndex = { version: 1, pages: [], entries: {} };
  const remap = new Map<string, number>();
  for (const source of [main, wang]) {
    for (const [path, [id, at, size]] of Object.entries(source.entries)) {
      const name = source === main ? path : 'data/wang_tiles/' + path;
      if (!/^data\/(?:wang_tiles\/.+|biome_impl\/biome_map[^/]*)\.png$/.test(name)
          || index.entries[name]) continue;
      const descriptor = source.pages[id];
      let page = remap.get(descriptor.file);
      if (page === undefined) {
        page = index.pages.push(descriptor) - 1;
        remap.set(descriptor.file, page);
      }
      index.entries[name] = [page, at, size];
    }
  }
  return index;
}

const tables = {
  'wand_config.js': 'sprite_distributions/wand_sprite_rates.json',
  'potion_config.js': 'material_data.json',
  'wobble_flags.js': 'biome_flags.json',
} as const;
const templateId = 'virtual:noitamap-telescope-templates';
const tablePrefix = 'virtual:noitamap-telescope-table/';
const tableId = (name: string, full: boolean) =>
  tablePrefix + (full ? 'full/' : 'default/') + name + '.js';

// The page and all worker builds share the same immutable manifest object.
const indexes = new WeakMap<Buffer, RuntimeAssetIndex>();
function decodeIndex(bytes: Buffer) {
  let index = indexes.get(bytes);
  if (!index) {
    index = JSON.parse(bytes.toString('utf8')) as RuntimeAssetIndex;
    indexes.set(bytes, index);
  }
  return index;
}

/** The original chains of top-level awaits run separately on every worker.
 * Resolve their immutable inputs when building the same lazy Telescope entry.
 * The full fork overrides material/biome JSON. Other inputs use the main
 * archive first and the original public/data fallback, just as fetch did. */
export function telescopeInputsPlugin(root: string, directories: string[], assets: ReturnType<typeof createRuntimeAssetInputs>): Plugin {
  const forks = new Set(directories.map(normalizePath));
  const tableIds = new Map<string, { name: string; full: boolean }>();
  for (const name of Object.values(tables)) for (const full of [true, false]) {
    tableIds.set(tableId(name, full), { name, full });
  }
  return {
    name: 'noitamap-telescope-inputs',
    enforce: 'pre',
    resolveId(id) {
      if (id === templateId || tableIds.has(id)) return '\0' + id;
    },
    load: {
      filter: { id: /^\0virtual:noitamap-telescope-(?:templates$|table\/)/ },
      async handler(id) {
        const table = tableIds.get(id.slice(1));
        if (!table && id !== '\0' + templateId) return;
        this.addWatchFile(resolve(root, 'public/data.zip'));
        const { manifests, assets: data } = await assets.read();
        const main = decodeIndex(data.get(manifests.main.file)!);
        if (!table) {
          this.addWatchFile(resolve(root, 'public/wang_tiles.zip'));
          const wang = decodeIndex(data.get(manifests.wang_tiles.file)!);
          return `export default ${JSON.stringify(telescopeTemplateIndex(main, wang))};`;
        }
        const { name, full } = table;
        const file = (folder: string) => {
          const path = resolve(root, folder, name);
          this.addWatchFile(path);
          return readFile(path);
        };
        const range = main.entries['data/' + name];
        const [raw, override] = await Promise.all([
          range ? data.get(main.pages[range[0]].file)!.subarray(range[1], range[1] + range[2])
            : file('public/data'),
          full ? file('lib/noita-telescope-vm/data') : undefined,
        ]);
        // Emit identical inputs once. Each consumer still parses its own
        // object so a fork can never mutate the other fork's game tables.
        if (override?.equals(raw)) return `export { default } from "${tableId(name, false)}";`;
        const json = JSON.stringify(JSON.parse((override ?? raw).toString('utf8')));
        return `export default ${JSON.stringify(json)};`;
      },
    },
    transform: {
      filter: { id: /\/(?:png_sanitizer|wobble_flags|potion_config|wand_config)\.js$/ },
      handler(code, id) {
        if (!forks.has(normalizePath(dirname(id)))) return;
        if (id.endsWith('/png_sanitizer.js')) {
          const source = /import \{ getFromZipFirst \} from ["']\.\/zip_extraction\.js["'];/;
          if (!source.test(code)) throw Error('Review changed template input in ' + id);
          const reader = resolve(root, 'src/telescope/template-inputs.ts');
          return { code: code.replace(source, `import { getFromZipFirst } from ${JSON.stringify(reader)};`), map: null };
        }
        const name = tables[id.slice(id.lastIndexOf('/') + 1) as keyof typeof tables];
        if (!name) return;
        const target = `await fetchSafeJson('../data/${name}')`;
        if (code.split(target).length !== 2) throw Error('Review changed table input in ' + id);
        const full = id.startsWith(normalizePath(resolve(root, 'lib/noita-telescope-vm/js')) + '/') && name !== tables['wand_config.js'];
        const input = tableId(name, full);
        return { code: `import startupTable from ${JSON.stringify(input)};\n` + code.replace(target, '/* @__PURE__ */ JSON.parse(startupTable)'), map: null };
      },
    },
  };
}
