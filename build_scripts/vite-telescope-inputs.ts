import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { normalizePath, type Plugin } from 'vite';
import { wandInputResolver } from './vite-wand-inputs.ts';
import { generationInputResolver } from './vite-generation-inputs.ts';
import { packMaterials } from './pack-materials.ts';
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
function decodeTemplate(bytes: Buffer) {
  const png = createRequire(import.meta.url)('upng-js');
  const image = png.decode(Uint8Array.from(bytes).buffer);
  const pixels = new Uint32Array(png.toRGBA8(image)[0]);
  if (!pixels.length || pixels.length !== image.width * image.height) throw Error('Invalid Telescope startup image');
  return { width: Number(image.width), height: Number(image.height), pixels };
}

type Template = ReturnType<typeof decodeTemplate>;

function packTemplate(image: Template) {
  const { pixels } = image;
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

/** A negative count means "reuse the base image's exact run stream".
 * The former browser lookup traversed each PNG in row order, so the last
 * pixel of each RGB wins. Store any differing pixels as index/RGBA pairs
 * after the palette, keeping even transparent template pixels lossless. */
export function packBiomePalette(base: Template, image: Template) {
  if (base.width !== image.width || base.height !== image.height) throw Error('Invalid biome palette dimensions');
  const slots = new Set(base.pixels);
  const winning = new Map<number, number>();
  // Native words contain raw RGBA, on either byte order. Only the
  // numeric correction offsets have a defined little-endian encoding.
  const mask = new Uint32Array(Uint8Array.of(255, 255, 255, 0).buffer)[0];
  for (let i = 0; i < base.pixels.length; i++) winning.set(base.pixels[i] & mask, image.pixels[i]);
  const words = Array.from(slots, color => winning.get(color & mask)!);
  for (let i = 0; i < base.pixels.length; i++) {
    if (image.pixels[i] !== winning.get(base.pixels[i] & mask)) words.push(i, image.pixels[i]);
  }
  const bytes = Buffer.from(new Uint32Array(words).buffer);
  for (let i = slots.size; i < words.length; i += 2) bytes.writeUInt32LE(words[i], i * 4);
  return [base.width, base.height, -slots.size, bytes.toString('base64')];
}

const tablePrefix = 'virtual:noitamap-telescope-table/';
const tableId = (name: string, full: boolean, columns = false) =>
  tablePrefix + (full ? 'full/' : 'default/') + name + (columns ? '.columns.js' : '.js');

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
  const resolveWandInput = wandInputResolver(root, directories);
  const resolveGenerationInput = generationInputResolver(root, directories);
  const tableIds = new Map<string, { name: string; full: boolean; columns?: boolean }>();
  for (const name of Object.values(tables)) for (const full of [true, false]) {
    tableIds.set(tableId(name, full), { name, full });
    if (name === tables['potion_config.js'])
      tableIds.set(tableId(name, full, true), { name, full, columns: true });
  }
  return {
    name: 'noitamap-telescope-inputs',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === templateId || tableIds.has(id)) return '\0' + id;
      return resolveWandInput(id, importer) ?? resolveGenerationInput(id, importer);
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
          const decoded = await Promise.all(startupImages.map(async name => {
            const range = index.entries[name];
            if (range) {
              const [id, start, size] = range;
              return decodeTemplate(data.get(index.pages[id].file)!.subarray(start, start + size));
            }
            // Same packaged fallback as telescope-assets.ts. Missing required
            // maps or an absent Mines overlay must fail the build.
            if (name !== 'data/biome_impl/biome_map_nightmare.png') throw Error('Missing template: ' + name);
            const path = resolve(root, 'lib/noita-telescope/data/biome_maps/biome_map_nightmare.png');
            this.addWatchFile(path);
            return decodeTemplate(await readFile(path));
          }));
          const images = startupImages.map((name, i) => [name,
            /biome_map_(background|foreground)\.png$/.test(name)
              ? packBiomePalette(decoded[0], decoded[i]) : packTemplate(decoded[i])]);
          return `export const packedTemplates = ${JSON.stringify(Object.fromEntries(images))};\nexport const wangPage = ${JSON.stringify(packed?.index ?? null)};\nexport default ${JSON.stringify(index)};`;
        }
        const { name, full, columns } = table;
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
        const compact = (bytes: Buffer) => JSON.stringify(JSON.parse(bytes.toString('utf8')));
        const json = compact(override ?? raw);
        // CRLF and the archive's whitespace do not distinguish two tables.
        // Compare the exact representation consumed by the generators.
        if (override && (override.equals(raw) || json === compact(raw)))
          return `export { default } from "${tableId(name, false, columns)}";`;
        return `export default ${JSON.stringify(columns ? packMaterials(json) : json)};`;
      },
    },
    transform: {
      filter: { id: /\/(?:png_sanitizer|wobble_flags|potion_config|wand_config)\.js$/ },
      handler(code, id) {
        id = normalizePath(id);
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
        const linked = code.replace(target, '/* @__PURE__ */ JSON.parse(startupTable)');
        // The browser no longer uses the reference library's file loader.
        // Remove the now-dead binding as well as the startup fetch.
        const local = linked.replace(/^import \{ fetchSafeJson \} from ["']\.\/utils\.js["'];$/m, '');
        if (/\bfetchSafeJson\s*\(/.test(local)) throw Error('Review additional table requests in ' + id);
        return { code: `import startupTable from ${JSON.stringify(input)};\n` + local, map: null };
      },
    },
  };
}
