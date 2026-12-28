import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { decode } from 'fast-png';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { isCardAsset, isRenderAsset } from '../src/data_sources/render-archive.mjs';

export const archiveFiles = {
  main: 'data.zip', pixel_scenes: 'pixel_scenes.zip', wang_tiles: 'wang_tiles.zip',
};

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pageBytes = 2 * 1024 * 1024;
const builds = new Map();

// The first layout opens the same small templates from either archive.
// Keep the two large non-layout winter templates on their own shared URL.
function wangGroup(path) {
  if (path.startsWith('static/')) return 'foreground';
  if (/^winter_caves(?:_2)?\.png$/.test(path)) return 'winter';
  return 'wang';
}

// Only prefetch inputs reused across seeds. The scene cache already warms
// individual renderable rooms. Keep the rest of the archives on demand.
const sharedGroups = new Set([
  'wang', 'foreground', 'biome-maps', 'mountain-entrance', 'variable-scenes',
  'coalmine-background', 'cave-backgrounds', 'room-backgrounds', 'gold-repair',
]);

// Group by what is consumed together. Alternate scene art and materials
// can be touched just once, so keep these pages considerably smaller than
// the sequential 2 MiB archive partitions.
function renderGroup(archive, path) {
  if (archive === 'wang_tiles') return wangGroup(path);
  if (archive === 'pixel_scenes') return 'scene-art';
  if (archive !== 'main') return;
  // The optional player overlay needs only the animation descriptor and
  // its sprite sheet. Never fetch the rest of enemies_gfx for that pair.
  if (path === 'data/enemies_gfx/player.png' || path === 'data/enemies_gfx/player.xml')
    return 'player-art';
  // Card icons are tiny and are opened individually from the UI.
  if (isCardAsset(path)) return path.startsWith('data/ui_gfx/') ? 'wand-ghost' : 'card-icons';
  if (path.startsWith('data/wang_tiles/') && path.endsWith('.png'))
    return wangGroup(path.slice('data/wang_tiles/'.length));
  if (path === 'data/materials.xml') return 'materials';
  if (path === 'data/materials_gfx/rock_hard_border.png') return 'gold-repair';
  // The live mountain border needs just this texture from the weather and
  // vegetation page, even when the rest of the biome is already painted.
  if (path === 'data/weather_gfx/background_coalmine.png') return 'coalmine-background';
  if (path.startsWith('data/weather_gfx/background_cave'))
    return /background_cave_(?:02|04_alt)\.png$/.test(path) ? 'room-backgrounds' : 'cave-backgrounds';
  // NG+ and Nightmare paint these on demand. Regular already has its
  // background in the static DZI and must not prefetch the extra pages.
  if (path.startsWith('data/weather_gfx/background') && path.endsWith('.png')) return 'biome-backgrounds';
  if (path === 'data/biome_impl/spliced/lavalake_pit_bottom.png') return 'nightmare-pit';
  if (!path.startsWith('data/biome_impl/') || !path.endsWith('.png')) return;
  if (path.startsWith('data/biome_impl/mountain/')) {
    const name = path.slice('data/biome_impl/mountain/'.length, -4);
    if (/^(?:left_entrance_below|left_stub|right|right_stub)_background$/.test(name) ||
        /^(?:left_bottom|right_bottom|left_entrance_below|left_entrance_bottom|left_stub_edge|right_entrance_bottom|right_stub|hall_b|hall_br|hall_r|hall_bottom|hall_bottom_2)(?:_visual)?$/.test(name))
      return 'mountain-entrance';
    return 'mountain';
  }
  if (/^data\/biome_impl\/biome_map[^/]*\.png$/.test(path)) return 'biome-maps';
  // Inventory varies per seed but these shop and liquid overlays are shared.
  if (/\/(?:shop(?:_second_row)?|oiltank[^/]*|container_\d+|potion_altar)_(?:visual|background)\.png$/.test(path))
    return 'variable-scenes';
  if (path.endsWith('_visual.png') || path.endsWith('_background.png') || path.endsWith('_fg.png') ||
      path.endsWith('_bg.png')) return 'scene-art';
  if (/^data\/biome_impl\/[^/]+\.png$/.test(path)) return 'biome-scenes';
}

/** Build-only extraction. ZIP pages retain every original file byte. */
export async function buildRuntimeAssets(root) {
  root = resolve(root);
  // Match the existing manifest's byte-based freshness, even on filesystems
  // that retain a timestamp across rapid same-size archive replacements.
  const sources = await Promise.all(Object.entries(archiveFiles).map(async ([key, file]) => {
    const bytes = await readFile(resolve(root, 'public', file));
    return { key, bytes, revision: hash(bytes) };
  }));
  const directory = resolve(root, 'public/biome_bg');
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter(file => file.isFile() && /\.png$/i.test(file.name)).map(file => file.name).sort();
  const backgrounds = await Promise.all(names.map(async name => ({ name, bytes: await readFile(resolve(directory, name)) })));
  const stamp = JSON.stringify([sources.map(source => source.revision), backgrounds.map(({ name, bytes }) => [name, hash(bytes)])]);
  const previous = builds.get(root);
  if (previous?.stamp === stamp) return previous.pending;
  const pending = prepare(sources, backgrounds);
  // Main and worker Vite plugins share one build; a changed input replaces it.
  builds.set(root, { stamp, pending });
  try { return await pending; }
  catch (error) {
    if (builds.get(root)?.pending === pending) builds.delete(root);
    throw error;
  }
}

/** Transparent artwork can round differently in browser image decoders even
 * when the encoded channels agree. Compact only opaque standalone backdrops.
 * Preserve the original for unsupported overrides and optional build tools. */
async function backgroundImage(source) {
  const { name, bytes } = source;
  if (bytes.length < 64) return source;
  try {
    const { default: sharp } = await import('sharp');
    const image = sharp(bytes, { limitInputPixels: 1024 * 1024 }), meta = await image.metadata();
    if (meta.format !== 'png' || meta.space !== 'srgb' || meta.depth !== 'uchar' || meta.hasProfile
      || meta.orientation || meta.pages > 1) return source;
    const original = await image.clone().ensureAlpha().raw().toBuffer();
    for (let i = 3; i < original.length; i += 4) if (original[i] !== 255) return source;
    const webp = await image.webp({ lossless: true, exact: true, effort: 5 }).toBuffer();
    if (webp.length >= bytes.length) return source;
    const { data, info } = await sharp(webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (info.width !== meta.width || info.height !== meta.height || !data.equals(original)) return source;
    return { name: name.replace(/\.png$/i, '.webp'), bytes: webp };
  } catch { return source; }
}

// The Mines border samples this texture on the CPU. Keep the original
// archive page for general reads, with a smaller exact pixel representation
// for browsers that can inflate it without running a PNG decoder.
function indexedBackdrop(bytes) {
  if (bytes.length < 64 || bytes.readUInt32BE(16) !== 512 || bytes.readUInt32BE(20) !== 256 ||
      bytes[24] !== 8 || bytes[25] !== 6) return;
  const { width, height, data } = decode(bytes);
  if (data.length !== width * height * 4) return;
  const palette = new Map();
  const indices = Buffer.alloc(width * height);
  const rgba = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let i = 0; i < indices.length; i++) {
    const color = rgba.readUInt32LE(i * 4);
    if ((color >>> 24) !== 255) return;
    if (!palette.has(color)) {
      if (palette.size === 256) return;
      palette.set(color, palette.size);
    }
    indices[i] = palette.get(color);
  }
  const table = Buffer.alloc(palette.size * 4);
  for (const [color, i] of palette) table.writeUInt32LE(color, i * 4);
  const compressed = gzipSync(Buffer.concat([table, indices]), { level: 9 });
  if (compressed.length < bytes.length) return { compressed, width, height, colors: palette.size };
}

async function prepare(sources, backgroundFiles) {
  const backgroundPage = Promise.all(backgroundFiles.map(backgroundImage));
  const assets = new Map();
  const manifests = {};
  const warm = new Map();
  const archiveRevisions = {};
  const add = (bytes, extension) => {
    const revision = hash(bytes), file = `game-assets/assets-${revision}.${extension}`;
    assets.set(file, bytes);
    return { file, revision, bytes: bytes.length };
  };
  for (const { key, bytes, revision } of sources) {
    archiveRevisions[key] = revision;
    const zip = await JSZip.loadAsync(bytes);
    const index = { version: 1, pages: [], entries: Object.create(null) };
    const groupPages = new Map();
    let remaining = [], originalLength = 0;
    const flush = (files, group) => {
      if (!files.length) return;
      const page = index.pages.length;
      let offset = 0;
      for (const [name, content] of files) {
        index.entries[name] = [page, offset, content.length];
        offset += content.length;
      }
      const data = Buffer.concat(files.map(([, bytes]) => bytes), offset);
      const descriptor = add(data, 'bin');
      // Several entrance and shop PNGs contain repeated editor metadata.
      // Keep the original file ranges and cache keys, even for older clients.
      if ((group === 'variable-scenes' || group === 'mountain-entrance') &&
          data.length >= 16 * 1024 && data.length <= 512 * 1024) {
        const compressed = gzipSync(data, { level: 9 });
        if (compressed.length + 4096 < data.length) descriptor.gzip = add(compressed, 'bin');
      }
      if (group === 'coalmine-background' && files.length === 1) {
        const packed = indexedBackdrop(files[0][1]);
        if (packed) {
          const { compressed, ...shape } = packed;
          descriptor.indexed = { ...shape, page: add(compressed, 'bin') };
        }
      }
      index.pages.push(descriptor);
      // Mines devices and Vault labs have placement-specific variants. A
      // cached default scene alone cannot supply the art for a new seed.
      const variants = group === 'scene-art' && files.some(([name]) =>
        /^data\/biome_impl\/(?:coalmine\/|vault\/lab)/.test(name));
      if (sharedGroups.has(group) || variants) warm.set(descriptor.file, descriptor);
    };
    // Retain each original 2 MiB boundary for unrelated files. A page with
    // no render inputs then keeps its URL and existing browser cache entry.
    for (const name of Object.keys(zip.files).sort()) {
      const entry = zip.files[name];
      if (entry.dir) continue;
      const content = await entry.async('nodebuffer');
      if (originalLength >= pageBytes || (originalLength && originalLength + content.length > pageBytes)) {
        flush(remaining); remaining = []; originalLength = 0;
      }
      // Preserve the alphabetic catalog order even when pages flush out of order.
      index.entries[name] = null;
      const group = renderGroup(key, name);
      if (group) {
        let bucket = groupPages.get(group);
        const limit = group === 'wang' ? pageBytes : group === 'card-icons' ? 16 * 1024 :
          (group === 'scene-art' || group === 'biome-scenes') ? 64 * 1024 : 512 * 1024;
        if (!bucket || (bucket.bytes && bucket.bytes + content.length > limit)) {
          if (bucket) flush(bucket.files, group);
          bucket = { files: [], bytes: 0 };
          groupPages.set(group, bucket);
        }
        bucket.files.push([name, content]);
        bucket.bytes += content.length;
      } else remaining.push([name, content]);
      originalLength += content.length;
    }
    flush(remaining);
    for (const [group, bucket] of groupPages) flush(bucket.files, group);
    manifests[key] = add(Buffer.from(JSON.stringify(index)), 'json');
    if (key === 'main') {
      // Keep the main catalog and its page addresses intact. Scene placement,
      // biome textures and terrain only need a subset of its directory.
      for (const [scope, include] of [['render', isRenderAsset], ['cards', isCardAsset]]) {
        const entries = Object.fromEntries(Object.entries(index.entries).filter(([name]) => include(name)));
        manifests[scope] = add(Buffer.from(JSON.stringify({ ...index, entries })), 'json');
      }
    }
  }
  // Native backdrops are opened together. Keep a single page with one copy
  // per texture. The standalone PNGs remain available at their original URLs.
  const backgrounds = await backgroundPage;
  const entries = {};
  let offset = 0;
  for (const { name, bytes } of backgrounds) {
    entries[name] = [0, offset, bytes.length];
    offset += bytes.length;
  }
  const page = add(Buffer.concat(backgrounds.map(file => file.bytes)), 'bin');
  manifests.biome_backgrounds = add(Buffer.from(JSON.stringify({ version: 1, pages: [page], entries })), 'json');
  warm.set(page.file, page);
  return { assets, manifests, archiveRevisions, warmPages: [...warm.values()] };
}
