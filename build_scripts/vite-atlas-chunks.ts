import { decode, encode } from 'fast-png';
import { readFileSync, statSync } from "node:fs";
import { createHash } from 'node:crypto';
import { dirname, resolve } from "node:path";
import type { Plugin } from "vite";

const ATLAS = "\0noitamap-sprite-atlas";
const PART = "\0noitamap-sprite-atlas-part-";
const PUBLIC_PART = "virtual:noitamap-sprite-atlas-part-";
const markerAtlas = 'virtual:noitamap-marker-atlas';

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

/** The filter controls use nine tiny frames, even when every marker is
 * already painted in a Daily. Extract their exact source pixels at build time. */
function filterIcons(sheet: Buffer, atlas: Record<string, { x: number; y: number; w: number; h: number }>) {
  const image = decode(sheet);
  if (image.channels !== 4 || image.depth !== 8) throw Error('Expected an RGBA sprite sheet');
  return Object.fromEntries(Object.entries(filters).map(([type, key]) => {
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

export function atlasChunksPlugin(root: string) {
  const path = resolve(root, "src/data/atlas.json");
  let stamp = "",
    parts: Record<string, unknown>[] = [];
  const readParts = () => {
    const stat = statSync(path),
      next = `${stat.mtimeMs}/${stat.size}`;
    if (next !== stamp) {
      parts = partitionAtlas(JSON.parse(readFileSync(path, "utf8")));
      stamp = next;
    }
    return parts;
  };
  return {
    name: "lazy-sprite-atlas-chunks",
    enforce: "pre",
    resolveId(this: void, id: string, importer?: string) {
      if (id === markerAtlas) return '\0' + markerAtlas;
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
    load(this: { addWatchFile(file: string): void }, id: string) {
      if (id === '\0' + markerAtlas) {
        this.addWatchFile(path);
        const sheetPath = resolve(root, 'public/assets/spritesheet.png');
        this.addWatchFile(sheetPath);
        const json = readFileSync(path);
        const revision = createHash('sha256').update(json).digest('hex');
        const icons = filterIcons(readFileSync(sheetPath), JSON.parse(json.toString()));
        return `export {default as url} from ${JSON.stringify(path + '?url&no-inline')};
          export const revision = ${JSON.stringify(revision)};
          export const filterIcons = ${JSON.stringify(icons)};`;
      }
      if (id !== ATLAS && !id.startsWith(PART)) return null;
      this.addWatchFile(path);
      const chunks = readParts();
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
