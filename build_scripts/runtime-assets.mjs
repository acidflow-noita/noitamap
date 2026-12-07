import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import JSZip from 'jszip';

export const archiveFiles = {
  main: 'data.zip', pixel_scenes: 'pixel_scenes.zip', wang_tiles: 'wang_tiles.zip',
};

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const pageBytes = 2 * 1024 * 1024;
const builds = new Map();

// Files opened together by biome generation and scene composition. Keeping
// Wang textures in the same order in both source archives gives them one URL.
function renderGroup(archive, path) {
  if (archive === 'wang_tiles') return path.startsWith('static/') ? 'foreground' : 'wang';
  if (archive !== 'main') return;
  if (path.startsWith('data/wang_tiles/') && path.endsWith('.png')) return 'wang';
  if (path === 'data/materials.xml') return 'materials';
  if (path.startsWith('data/weather_gfx/background_cave')) return 'cave-backgrounds';
  if (!path.startsWith('data/biome_impl/') || !path.endsWith('.png')) return;
  if (path.startsWith('data/biome_impl/mountain/')) return 'mountain';
  if (/^data\/biome_impl\/biome_map[^/]*\.png$/.test(path)) return 'biome-maps';
  if (/^data\/biome_impl\/[^/]+\.png$/.test(path)) return 'biome-scenes';
  if (path.endsWith('_visual.png') || path.endsWith('_background.png')) return 'scene-art';
}

/** Build-only extraction. Pages contain the original file bytes, including PNGs;
 * no decoding, recolouring, atlas packing or extra compression takes place. */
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

async function prepare(sources, backgrounds) {
  const assets = new Map();
  const manifests = {};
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
    const flush = files => {
      if (!files.length) return;
      const page = index.pages.length;
      let offset = 0;
      for (const [name, content] of files) {
        index.entries[name] = [page, offset, content.length];
        offset += content.length;
      }
      index.pages.push(add(Buffer.concat(files.map(([, bytes]) => bytes), offset), 'bin'));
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
        const limit = group === 'wang' ? pageBytes : 512 * 1024;
        if (!bucket || (bucket.bytes && bucket.bytes + content.length > limit)) {
          if (bucket) flush(bucket.files);
          bucket = { files: [], bytes: 0 };
          groupPages.set(group, bucket);
        }
        bucket.files.push([name, content]);
        bucket.bytes += content.length;
      } else remaining.push([name, content]);
      originalLength += content.length;
    }
    flush(remaining);
    for (const bucket of groupPages.values()) flush(bucket.files);
    manifests[key] = add(Buffer.from(JSON.stringify(index)), 'json');
  }
  // All native biome backgrounds are opened together on F5. Keep their exact
  // published PNGs in one content-addressed page, including standalone overrides.
  const entries = {};
  let offset = 0;
  for (const { name, bytes } of backgrounds) {
    entries[name] = [0, offset, bytes.length];
    offset += bytes.length;
  }
  const page = add(Buffer.concat(backgrounds.map(file => file.bytes)), 'bin');
  manifests.biome_backgrounds = add(Buffer.from(JSON.stringify({ version: 1, pages: [page], entries })), 'json');
  return { assets, manifests, archiveRevisions };
}
