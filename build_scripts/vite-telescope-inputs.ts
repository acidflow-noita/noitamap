import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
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
const startupImages = [
  'data/biome_impl/biome_map.png',
  'data/biome_impl/biome_map_background.png',
  'data/biome_impl/biome_map_foreground.png',
  'data/biome_impl/biome_map_newgame_plus.png',
  'data/biome_impl/biome_map_nightmare.png',
  'data/wang_tiles/extra_layers/coalmine.png',
];

/** Decode with Telescope's PNG library, including RGB underneath transparent
 * pixels. The tiny startup images have long runs and at most 256 colors.
 * Store an RGBA palette followed by (run length - 1, palette index) pairs. */
function packTemplate(bytes: Buffer) {
  const png = createRequire(import.meta.url)('upng-js');
  const image = png.decode(Uint8Array.from(bytes).buffer);
  const pixels = new Uint32Array(png.toRGBA8(image)[0]);
  if (!pixels.length || pixels.length !== image.width * image.height) throw Error('Invalid Telescope startup image');
  const colors = new Map<number, number>(), palette: number[] = [], runs: number[] = [];
  for (let i = 0; i < pixels.length;) {
    const color = pixels[i];
    let slot = colors.get(color);
    if (slot === undefined) {
      slot = colors.size;
      if (slot >= 256) throw Error('Review changed Telescope startup palette');
      colors.set(color, slot);
      palette.push(...new Uint8Array(pixels.buffer, i * 4, 4));
    }
    const start = i++;
    while (i < pixels.length && pixels[i] === color && i - start < 256) i++;
    runs.push(i - start - 1, slot);
  }
  return [image.width, image.height, colors.size, Buffer.from([...palette, ...runs]).toString('base64')];
}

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
        const { manifests, assets: data, wang: packed } = await assets.read();
        const main = decodeIndex(data.get(manifests.main.file)!);
        if (!table) {
          this.addWatchFile(resolve(root, 'public/wang_tiles.zip'));
          const wang = decodeIndex(data.get(manifests.wang_tiles.file)!);
          const index = telescopeTemplateIndex(main, wang);
          const images = await Promise.all(startupImages.map(async name => {
            const range = index.entries[name];
            if (range) {
              const [id, start, size] = range;
              return [name, packTemplate(data.get(index.pages[id].file)!.subarray(start, start + size))];
            }
            // Same packaged fallback as telescope-assets.ts. Missing required
            // maps or an absent Mines overlay must fail the build.
            if (name !== 'data/biome_impl/biome_map_nightmare.png') throw Error('Missing template: ' + name);
            const path = resolve(root, 'lib/noita-telescope/data/biome_maps/biome_map_nightmare.png');
            this.addWatchFile(path);
            return [name, packTemplate(await readFile(path))];
          }));
          return `export const packedTemplates = ${JSON.stringify(Object.fromEntries(images))};\nexport const wangPage = ${JSON.stringify(packed?.index ?? null)};\nexport default ${JSON.stringify(index)};`;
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
          const decode = 'const UPNG = await loadUpng();';
          if (!source.test(code) || code.split(decode).length !== 2) throw Error('Review changed template input in ' + id);
          const reader = resolve(root, 'src/telescope/template-inputs.ts');
          // Both forks accept the same bitmap option after browser transforms,
          // but only one destructures the options parameter.
          return { code: code.replace(source, `import { getFromZipFirst, preparedTemplate, preparedWang } from ${JSON.stringify(reader)};`)
            .replace(decode, `if (arguments[1]?.bitmap === false) {
              const prepared = preparedTemplate(url) ?? await preparedWang(url);
              if (prepared) return prepared;
            }
            ${decode}`), map: null };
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
