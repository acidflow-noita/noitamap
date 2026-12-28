import { decode, encode } from 'fast-png';
import { readFileSync, statSync } from "node:fs";
import { createHash } from 'node:crypto';
import { dirname, resolve } from "node:path";
import type { Plugin } from "vite";
import { packMarkerAtlas, packMarkerSheet, type MarkerAtlas } from './marker-sheet.ts';

const ATLAS = "\0noitamap-sprite-atlas";
const PART = "\0noitamap-sprite-atlas-part-";
const PUBLIC_PART = "virtual:noitamap-sprite-atlas-part-";
const markerAtlas = 'virtual:noitamap-marker-atlas';
const eyeArt = 'virtual:noitamap-eye-art';

/** The source sheets put each 11×7 glyph on a separate line. Store the
 * five masks once. The viewer can draw the native spacing synchronously. */
function eyeGlyphs(root: string, watch: (file: string) => void) {
  const glyphs: number[][] = [];
  const messages: Record<string, string[]> = {};
  for (const code of ['E1','W1','E2','W2','E3','W3','E4','W4','E5']) {
    const file = resolve(root, 'public/data/secret_messages/eye_message_' + code + '.png');
    watch(file);
    const { data, width, height, channels, depth } = decode(readFileSync(file));
    if (width !== 473 || height % 7 || channels !== 4 || depth !== 8) throw Error('Unexpected eye sheet ' + code);
    const lines = messages[code] = [] as string[];
    for (let y = 0; y < height; y += 7) {
      let line = '';
      for (let x = (lines.length % 2) * 6; x + 11 <= width; x += 12) {
        const mask: number[] = [];
        for (let p = 0; p < 77; ++p) {
          if (data[((y + Math.floor(p / 11)) * width + x + p % 11) * 4 + 3]) mask.push(p);
        }
        if (!mask.length) break;
        const index = glyphs.findIndex(g => g.length === mask.length && g.every((n, i) => n === mask[i]));
        line += index < 0 ? glyphs.push(mask) - 1 : index;
      }
      lines.push(line);
    }
  }
  if (glyphs.length !== 5) throw Error('Unexpected eye glyphs');
  return { glyphs, messages };
}

/** Keep every field (including animation metadata) without one giant JS
 * module. These remain dynamic script imports: no new CSP connect-src fetch. */
export function partitionAtlas(
  atlas: Record<string, unknown>,
  budget = 180_000,
) {
  const parts: Record<string, unknown>[] = [];
  let current: Record<string, unknown> = {},
    bytes = 2,
    entries = 0;
  for (const [key, value] of Object.entries(atlas).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const entryBytes = Buffer.byteLength(JSON.stringify({ [key]: value }));
    if (bytes + entryBytes > budget && entries) {
      parts.push(current);
      current = {};
      bytes = 2;
      entries = 0;
    }
    current[key] = value;
    bytes += entryBytes;
    entries++;
  }
  if (Object.keys(current).length) parts.push(current);
  return parts;
}

const filters: Record<string, string> = {
  w: 'wand:handgun', s: 'spell:mana', i: 'item:wandstone', c: 'item:chest_random_super',
  p: 'item:potion:acid', h: 'item:heart_extrahp', pk: 'item:perks/critical_hit',
  e: 'spell:exploding_deer', pi: 'pillar:pillar_part_secretall',
};

/** The search filters and orb pins request these tiny standalone files on
 * every first visit. Keep the original encoded bytes, including alpha. */
function startupIcons(root: string, watch: (file: string) => void) {
  const files = [
    'spatial_awareness/spatial_awareness_holy_mountain.png',
    ...['bosses', 'orbs', 'alchemy-ap', 'alchemy-lc'].map(name => 'overlay-toggles/icon-' + name + '.webp'),
    ...Array.from({ length: 11 }, (_, i) => 'orbs/orb_' + String(i).padStart(2, '0') + '.png'),
  ];
  return Object.fromEntries(files.map(file => {
    const path = 'assets/icons/' + file, source = resolve(root, 'public', path);
    watch(source);
    const format = file.endsWith('.png') ? 'png' : 'webp';
    return [path, 'data:image/' + format + ';base64,' + readFileSync(source).toString('base64')];
  }));
}

/** Extract the exact first frames used by the filters and the collected
 * orb overlay. Reading the whole GPU sprite sheet back just for this icon
 * can stall the first map frame. */
function toolbarIcons(sheet: Buffer, atlas: MarkerAtlas) {
  const image = decode(sheet);
  if (image.channels !== 4 || image.depth !== 8) throw Error('Expected an RGBA sprite sheet');
  return Object.fromEntries(Object.entries({ ...filters, collected: 'item:orbs/orb' }).map(([type, key]) => {
    const { x, y, w, h } = atlas[key];
    const pixels = new Uint8Array(w * h * 4);
    for (let row = 0; row < h; row++) {
      const start = ((y + row) * image.width + x) * 4;
      pixels.set(image.data.subarray(start, start + w * 4), row * w * 4);
    }
    const png = encode({ width: w, height: h, channels: 4, depth: 8, data: pixels });
    return [type, 'data:image/png;base64,' + Buffer.from(png).toString('base64')];
  }));
}

async function readAtlas(path: string, sheetPath: string, production: boolean) {
  const original = readFileSync(path), png = readFileSync(sheetPath);
  const source = JSON.parse(original.toString()) as MarkerAtlas;
  const packed = production ? packMarkerSheet(png, source) : undefined;
  const atlas = packed?.atlas ?? source;
  const fallback = packed?.sheet ?? png;
  // Keep the packed PNG as a same-layout fallback. Only the selected
  // asset is requested, including by the Daily cache worker.
  let sheet = fallback;
  if (packed) {
    const { default: sharp } = await import('sharp');
    const webp = await sharp(fallback).webp({ lossless: true, exact: true, effort: 3 }).toBuffer();
    if (webp.length < fallback.length) sheet = webp;
  }
  const json = packed ? Buffer.from(JSON.stringify(packMarkerAtlas(atlas))) : original;
  return {
    json, sheet, fallback, packed: !!packed, parts: partitionAtlas(atlas),
    icons: toolbarIcons(fallback, atlas),
    revision: createHash('sha256').update(json).digest('hex'),
    sheetRevision: createHash('sha256').update(sheet).digest('hex'),
  };
}

// Nested worker and application builds use identical coordinates and URLs.
let cached: { stamp: string; value: ReturnType<typeof readAtlas> } | undefined;
export function atlasChunksPlugin(root: string) {
  const path = resolve(root, 'src/data/atlas.json'), sheetPath = resolve(root, 'public/assets/spritesheet.png');
  let production = false;
  return {
    name: "lazy-sprite-atlas-chunks",
    enforce: "pre",
    configResolved(this: void, config: { command: string }) { production = config.command === 'build'; },
    resolveId(this: void, id: string, importer?: string) {
      if (id === markerAtlas || id === eyeArt) return '\0' + id;
      if (id.startsWith(PUBLIC_PART))
        return PART + id.slice(PUBLIC_PART.length);
      if (
        id === path ||
        (importer &&
          id.startsWith(".") &&
          resolve(dirname(importer), id) === path)
      )
        return ATLAS;
    },
    async load(this: {
      addWatchFile(file: string): void;
      emitFile(asset: { type: 'asset'; name: string; source: Uint8Array }): string;
    }, id: string) {
      if (id === '\0' + eyeArt) {
        const { glyphs, messages } = eyeGlyphs(root, file => this.addWatchFile(file));
        return `export const glyphs = ${JSON.stringify(glyphs)}, messages = ${JSON.stringify(messages)};`;
      }
      if (id !== '\0' + markerAtlas && id !== ATLAS && !id.startsWith(PART)) return null;
      this.addWatchFile(path);
      this.addWatchFile(sheetPath);
      const a = statSync(path), b = statSync(sheetPath);
      const stamp = [root, production, a.mtimeMs, a.size, b.mtimeMs, b.size].join('/');
      if (cached?.stamp !== stamp) cached = { stamp, value: readAtlas(path, sheetPath, production) };
      const { parts: chunks, sheet, fallback, json, packed, revision, sheetRevision, icons } = await cached.value;
      if (id === '\0' + markerAtlas) {
        const { collected, ...filters } = icons;
        const asset = (name: string, source: Uint8Array) =>
          'import.meta.ROLLUP_FILE_URL_' + this.emitFile({ type: 'asset', name, source });
        const webp = fallback !== sheet;
        const files = packed
          ? `export const url = ${asset('atlas.json', json)}, sheetUrl = ${asset(webp ? 'markers.webp' : 'markers.png', sheet)};`
          : `export {default as url} from ${JSON.stringify(path + '?url&no-inline')};
             export const sheetUrl = './assets/spritesheet.png?v=${sheetRevision}';`;
        return `${files}
          export const revision = ${JSON.stringify(revision)};
          export const fallbackSheetUrl = ${webp ? asset('markers.png', fallback) : 'undefined'};
          export const sheetRevision = ${JSON.stringify(sheetRevision)};
          export const collectedOrbIcon = ${JSON.stringify(collected)};
          const embedded = ${JSON.stringify(startupIcons(root, file => this.addWatchFile(file)))};
          export function startupIcon(path) { return Object.hasOwn(embedded, path) ? embedded[path] : path; }
          export const filterIcons = ${JSON.stringify(filters)};`;
      }
      if (id === ATLAS) {
        return `const parts = await Promise.all([${chunks.map((_, i) => `import(${JSON.stringify(PUBLIC_PART + i)})`).join(",")}]);\nexport default Object.assign({}, ...parts.map(part => part.default));`;
      }
      const index = Number(id.slice(PART.length));
      if (!Number.isInteger(index) || !chunks[index])
        throw new Error(`Unknown sprite atlas part: ${id}`);
      return `export default JSON.parse(${JSON.stringify(JSON.stringify(chunks[index]))});`;
    },
  } satisfies Plugin;
}
