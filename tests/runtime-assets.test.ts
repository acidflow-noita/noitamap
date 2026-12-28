import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { build } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';
import { archiveFiles, buildRuntimeAssets, type RuntimeAssetIndex } from '../build_scripts/runtime-assets';
import { verifiedCaveTexture } from '../build_scripts/vite-telescope-scenes';
import { dataArchivesPlugin } from '../build_scripts/vite-data-archives';

const roots: string[] = [];
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
type Entries = Record<string, Uint8Array | string>;
async function archive(root: string, key: keyof typeof archiveFiles, entries: Entries, date = 0) {
  const zip = new JSZip();
  for (const [name, bytes] of Object.entries(entries)) zip.file(name, bytes, { date: new Date(2000 + date, 0, 1) });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  await writeFile(resolve(root, 'public', archiveFiles[key]), bytes);
  return bytes;
}
async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), 'noitamap-runtime-assets-')); roots.push(root);
  await mkdir(resolve(root, 'public/biome_bg'), { recursive: true });
  for (const key of Object.keys(archiveFiles) as (keyof typeof archiveFiles)[])
    await archive(root, key, { [`${key}.txt`]: key });
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

it('shares only the verified 256px cave backdrop and keeps other assets eligible for the ordinary path', async () => {
  const root = await fixture(), path = 'data/weather_gfx/background_cave_02.png';
  const bytes = await (await JSZip.loadAsync(await readFile('public/data.zip'))).file(path)!.async('nodebuffer');
  expect(verifiedCaveTexture(await buildRuntimeAssets(root))).toBe(false);
  await archive(root, 'main', { [path]: bytes });
  expect(verifiedCaveTexture(await buildRuntimeAssets(root))).toBe(true);
  bytes[bytes.length - 1] ^= 1;
  await archive(root, 'main', { [path]: bytes });
  expect(verifiedCaveTexture(await buildRuntimeAssets(root))).toBe(false);
  bytes.writeUInt32BE(512, 16);
  await archive(root, 'main', { [path]: bytes });
  expect(verifiedCaveTexture(await buildRuntimeAssets(root))).toBe(false);
});

it('serves biome artwork in one page and changes its revision when a standalone image changes', async () => {
  const root = await fixture(), dir = resolve(root, 'public/biome_bg');
  await writeFile(resolve(dir, 'a.png'), Buffer.from([1, 2]));
  await writeFile(resolve(dir, 'b.png'), Buffer.from([3, 4, 5]));
  const old = await buildRuntimeAssets(root);
  const index: RuntimeAssetIndex = JSON.parse(old.assets.get(old.manifests.biome_backgrounds.file)!.toString());
  expect(index.entries).toEqual({ 'a.png': [0, 0, 2], 'b.png': [0, 2, 3] });
  expect(index.pages).toHaveLength(1);
  expect(old.assets.get(index.pages[0].file)).toEqual(Buffer.from([1, 2, 3, 4, 5]));
  await writeFile(resolve(dir, 'a.png'), Buffer.from([6, 7]));
  const next = await buildRuntimeAssets(root);
  expect(next.manifests.biome_backgrounds).not.toEqual(old.manifests.biome_backgrounds);
  expect(next.manifests.main).toEqual(old.manifests.main);
});

it('preserves each original byte and path across page boundaries, including PNGs and empty files', async () => {
  const root = await fixture();
  const entries: Entries = {
    'data/empty.txt': '',
    'data/日本語.txt': 'actual\ntext with \\n preserved',
    'data/small.bin': new Uint8Array([0, 1, 2, 255, 0]),
    'data/large.bin': new Uint8Array(2 * 1024 * 1024 + 17).fill(71),
    'data/image.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==', 'base64'),
  };
  const bytes = await archive(root, 'main', entries);
  const built = await buildRuntimeAssets(root);
  const manifest = built.manifests.main;
  const index: RuntimeAssetIndex = JSON.parse(built.assets.get(manifest.file)!.toString());
  expect(built.archiveRevisions.main).toBe(digest(bytes));
  expect(index.version).toBe(1);
  expect(Object.keys(index.entries)).toEqual(Object.keys(entries).sort());
  expect(index.pages).toHaveLength(3);
  for (const [name, expected] of Object.entries(entries)) {
    const [page, offset, length] = index.entries[name];
    const descriptor = index.pages[page], original = Buffer.from(expected);
    const data = built.assets.get(descriptor.file)!;
    expect(descriptor).toEqual({ file: `game-assets/assets-${digest(data)}.bin`, revision: digest(data), bytes: data.length });
    expect(offset).toBeGreaterThanOrEqual(0);
    expect(offset + length).toBeLessThanOrEqual(data.length);
    expect(data.subarray(offset, offset + length).equals(original)).toBe(true);
    if (data.length > 2 * 1024 * 1024) expect(data.equals(Buffer.from(entries['data/large.bin']))).toBe(true);
  }
  for (const descriptor of Object.values(built.manifests)) {
    const contents = built.assets.get(descriptor.file)!;
    expect(descriptor.revision).toBe(digest(contents));
    expect(descriptor.bytes).toBe(contents.length);
  }
  expect(await readFile(resolve(root, 'public/data.zip'))).toEqual(bytes);
});

it('shares identical Wang pages across archives and isolates scene art from unrelated downloads', async () => {
  const root = await fixture();
  const layer = 'data/biome_impl/crypt/beam_visual.png';
  const filler = 'data/biome_impl/crypt/chamber.png';
  const wang = 'data/wang_tiles/crypt.png';
  await archive(root, 'main', { [layer]: 'decoration', [filler]: 'material', [wang]: 'terrain' });
  await archive(root, 'wang_tiles', { 'crypt.png': 'terrain', 'static/watchtower_fg.png': 'foreground' });
  const result = await buildRuntimeAssets(root);
  const catalog = (key: keyof typeof archiveFiles): RuntimeAssetIndex =>
    JSON.parse(result.assets.get(result.manifests[key].file)!.toString());
  const main = catalog('main'), tiles = catalog('wang_tiles');
  const page = (index: RuntimeAssetIndex, name: string) => index.pages[index.entries[name][0]].file;
  expect(Object.keys(main.entries)).toEqual([layer, filler, wang].sort());
  expect(page(main, layer)).not.toBe(page(main, filler));
  expect(page(main, wang)).toBe(page(tiles, 'crypt.png'));
  expect(page(tiles, 'static/watchtower_fg.png')).not.toBe(page(tiles, 'crypt.png'));
});

it('loads the Mines border without fetching the vegetation and unrelated weather textures', async () => {
  const root = await fixture();
  const mine = 'data/weather_gfx/background_coalmine.png';
  const other = 'data/weather_gfx/background_snowcave.png';
  const foliage = 'data/vegetation/tree.png';
  const pit = 'data/biome_impl/spliced/lavalake_pit_bottom.png';
  const island = 'data/biome_impl/spliced/mountain_lake.png';
  const source = Buffer.from('Mines pixels');
  await archive(root, 'main', { [mine]: source, [other]: 'snow', [foliage]: 'tree', [pit]: 'pit', [island]: 'lake' });
  const built = await buildRuntimeAssets(root);
  const index: RuntimeAssetIndex = JSON.parse(built.assets.get(built.manifests.main.file)!.toString());
  const [page, offset, size] = index.entries[mine];
  expect(offset).toBe(0);
  expect(size).toBe(source.length);
  expect(index.pages[page].revision).toBe(digest(source));
  expect(built.assets.get(index.pages[page].file)).toEqual(source);
  expect(index.entries[foliage][0]).not.toBe(index.entries[other][0]);
  expect(index.entries[pit][0]).not.toBe(index.entries[island][0]);
  expect(index.pages[index.entries[pit][0]].bytes).toBe(3);
  expect(index.pages[index.entries[other][0]].bytes).toBe(4);
  expect(index.entries[foliage][0]).not.toBe(page);
  expect(built.warmPages).toContainEqual(index.pages[page]);
  expect(built.warmPages).not.toContainEqual(index.pages[index.entries[foliage][0]]);
  expect(built.warmPages).not.toContainEqual(index.pages[index.entries[pit][0]]);
  expect(built.warmPages).not.toContainEqual(index.pages[index.entries[other][0]]);
});

it('keeps on-demand files in the catalog and warms shared scene inputs only once', async () => {
  const root = await fixture();
  const shopArt = 'shop'.repeat(4096);
  const names = {
    'data/biome_impl/mountain/left_stub_background.png': 'entrance',
    'data/biome_impl/crypt/shop_visual.png': shopArt,
    'data/biome_impl/vault/lab_puzzle_background.png': 'vault lab',
    'data/wang_tiles/crypt.png': 'shared',
    'data/entities/animals/wolf.xml': 'enemy',
    'data/biome_impl/rare/oneoff.png': 'one room',
    'data/scripts/biomes/test.lua': 'script',
  };
  await archive(root, 'main', names);
  await archive(root, 'wang_tiles', { 'crypt.png': 'shared' });
  const built = await buildRuntimeAssets(root);
  const index: RuntimeAssetIndex = JSON.parse(built.assets.get(built.manifests.main.file)!.toString());
  const keys = built.warmPages.map(page => page.file);
  expect(new Set(keys).size).toBe(keys.length);
  const shop = index.pages[index.entries['data/biome_impl/crypt/shop_visual.png'][0]];
  const packed = built.assets.get(shop.gzip!.file)!;
  expect(packed.length).toBeLessThan(shop.bytes);
  expect(gunzipSync(packed)).toEqual(built.assets.get(shop.file));
  for (const [name, text] of Object.entries(names)) {
    const [id, start, length] = index.entries[name];
    const { file } = index.pages[id];
    expect(built.assets.get(file)!.subarray(start, start + length).toString()).toBe(text);
    expect(keys.includes(file)).toBe(['entrance', shopArt, 'vault lab', 'shared'].includes(text));
  }
});

it('delivers both optional player files in one unprefetched page without unrelated art', async () => {
  const root = await fixture();
  const png = 'data/enemies_gfx/player.png', xml = 'data/enemies_gfx/player.xml';
  const extra = 'data/enemies_gfx/player_alt.png';
  await archive(root, 'main', { [png]: 'pixels', [xml]: '<sprite/>', [extra]: 'other' });
  const built = await buildRuntimeAssets(root);
  const index: RuntimeAssetIndex = JSON.parse(built.assets.get(built.manifests.main.file)!.toString());
  const page = index.entries[png][0];
  expect(index.entries[xml][0]).toBe(page);
  expect(index.entries[extra][0]).not.toBe(page);
  expect(built.warmPages).not.toContainEqual(index.pages[page]);
  expect(built.assets.get(index.pages[page].file)!.toString()).toBe('pixels<sprite/>');
});

it('keeps optional card sprites in small pages outside the idle queue', async () => {
  const root = await fixture();
  const wand = 'data/items_gfx/wands/wand_0023.png';
  const ghost = 'data/ui_gfx/animal_icons/wand_ghost.png';
  const other = 'data/entities/player.xml';
  await archive(root, 'main', { [wand]: 'wand', [ghost]: 'ghost', [other]: 'xml' });
  const built = await buildRuntimeAssets(root);
  const read = (key: string): RuntimeAssetIndex =>
    JSON.parse(built.assets.get(built.manifests[key].file)!.toString());
  const main = read('main'), cards = read('cards');
  expect(Object.keys(cards.entries)).toEqual([wand, ghost]);
  expect(main.entries[other]).toBeDefined();
  for (const path of [wand, ghost]) {
    const descriptor = cards.pages[cards.entries[path][0]];
    expect(built.warmPages).not.toContainEqual(descriptor);
    expect(descriptor.bytes).toBe(path === wand ? 4 : 5);
    expect(main.entries[path]).toEqual(cards.entries[path]);
  }
});

it('shares concurrent builds, ignores ZIP metadata for page identity and detects changed source bytes', async () => {
  const root = await fixture();
  const entries = { 'b.txt': 'second', 'a.txt': 'first' };
  await archive(root, 'main', entries);
  const [a, b] = await Promise.all([buildRuntimeAssets(root), buildRuntimeAssets(root)]);
  expect(a).toBe(b);
  await archive(root, 'main', { 'a.txt': 'first', 'b.txt': 'second' }, 1);
  const reordered = await buildRuntimeAssets(root);
  expect(reordered.archiveRevisions.main).not.toBe(a.archiveRevisions.main);
  expect(reordered.manifests).toEqual(a.manifests);
  expect(reordered.assets).toEqual(a.assets);
  await archive(root, 'main', { ...entries, 'a.txt': 'other' }, 1);
  const changed = await buildRuntimeAssets(root);
  expect(changed.manifests.main).not.toEqual(a.manifests.main);
  expect(changed.manifests.wang_tiles).toEqual(a.manifests.wang_tiles);
  expect(changed.manifests.pixel_scenes).toEqual(a.manifests.pixel_scenes);
});

it('keeps roots independent and retries a broken build instead of retaining a rejected preparation', async () => {
  const root = await fixture(), other = await fixture();
  await writeFile(resolve(root, 'public/data.zip'), 'not a zip');
  await expect(buildRuntimeAssets(root)).rejects.toThrow();
  const reference = await buildRuntimeAssets(other);
  await archive(root, 'main', { 'main.txt': 'fixed' });
  const recovered = await buildRuntimeAssets(root);
  expect(recovered.manifests.main).not.toEqual(reference.manifests.main);
  expect(await buildRuntimeAssets(other)).toBe(reference);
});

it('emits a valid empty catalog for an empty archive', async () => {
  const root = await fixture();
  await archive(root, 'main', {});
  const built = await buildRuntimeAssets(root);
  expect(JSON.parse(built.assets.get(built.manifests.main.file)!.toString()))
    .toEqual({ version: 1, entries: {}, pages: [] });
});

it('serves immutable dev assets under the configured base with exact bytes, HEAD and a real missing-file response', async () => {
  const root = await fixture(), plugin = dataArchivesPlugin(root);
  (plugin.configResolved as Function)({ command: 'serve', base: '/preview/' });
  let handle: Function | undefined;
  (plugin.configureServer as Function)({ middlewares: { use: (handler: Function) => { handle = handler; } } });
  const built = await buildRuntimeAssets(root), descriptor = built.manifests.main;
  const request = async (url: string, method = 'GET') => {
    const response = { statusCode: 200, setHeader: vi.fn(), end: vi.fn() }, next = vi.fn();
    await handle!({ url, method }, response, next);
    return { response, next };
  };
  for (const method of ['GET', 'HEAD']) {
    const { response, next } = await request('/preview/' + descriptor.file + '?test=1', method);
    expect(next).not.toHaveBeenCalled();
    expect(response.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json');
    expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'public, max-age=31536000, immutable');
    expect(response.setHeader).toHaveBeenCalledWith('Content-Length', descriptor.bytes);
    expect(response.end).toHaveBeenCalledWith(method === 'HEAD' ? undefined : built.assets.get(descriptor.file));
  }
  const { response } = await request('/preview/game-assets/missing.json');
  expect(response.statusCode).toBe(404);
  expect((await request('/preview/unrelated')).next).toHaveBeenCalledOnce();
});

it.each([false, true])('emits byte-identical pages for the app and worker when the map checkout is external: %s', async outsideRoot => {
  const root = await fixture();
  const app = outsideRoot ? resolve(root, 'contributor/pro') : root;
  await mkdir(app, { recursive: true });
  await writeFile(resolve(app, 'index.html'), '<script type="module" src="./entry.js"></script>');
  await writeFile(resolve(app, 'entry.js'), `import { assetManifests } from 'virtual:noitamap-asset-pages';
    console.log(assetManifests); new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });`);
  await writeFile(resolve(app, 'worker.js'), `import { assetManifests } from 'virtual:noitamap-asset-pages'; postMessage(assetManifests);`);
  const expected = await buildRuntimeAssets(root), outDir = resolve(app, 'output');
  await build({ configFile: false, root: app, base: '/preview/', logLevel: 'silent',
    plugins: [dataArchivesPlugin(root)], worker: { plugins: () => [dataArchivesPlugin(root)] },
    build: { outDir, minify: false } });
  for (const [file, bytes] of expected.assets) expect(await readFile(resolve(outDir, file))).toEqual(bytes);
  if (!outsideRoot) for (const file of Object.values(archiveFiles))
    expect(await readFile(resolve(outDir, file))).toEqual(await readFile(resolve(root, 'public', file)));
});

it('keeps small run-specific images separate from large backgrounds, winter templates and texture inventories', async () => {
  const root = await fixture();
  const main = {
    'data/biome_impl/crypt/shop_visual.png': 'shelf',
    'data/biome_impl/potion_altar_visual.png': 'altar',
    'data/biome_impl/snowcave/shop_visual.png': 'shelf2',
    'data/biome_impl/coalmine/oiltank_4_background.png': 'tank',
    'data/biome_impl/coalmine/unused_background.png': new Uint8Array(500000),
    'data/biome_impl/mountain/left_stub_background.png': 'backdrop',
    'data/biome_impl/mountain/left_stub_edge.png': 'edge',
    'data/biome_impl/mountain/floating_island_visual.png': new Uint8Array(91000),
    'data/materials_gfx/rock_hard_border.png': 'repair',
    'data/materials_gfx/other.png': new Uint8Array(600000),
    'data/wang_tiles/crypt.png': 'crypt',
    'data/wang_tiles/winter_caves_2.png': new Uint8Array(202000),
  };
  await archive(root, 'main', main);
  await archive(root, 'wang_tiles', { 'crypt.png': 'crypt', 'winter_caves_2.png': new Uint8Array(202000) });
  const built = await buildRuntimeAssets(root);
  const page = (key: string, name: string) => {
    const index: RuntimeAssetIndex = JSON.parse(built.assets.get(built.manifests[key].file)!.toString());
    return index.pages[index.entries[name][0]];
  };
  const art = page('main', 'data/biome_impl/crypt/shop_visual.png');
  for (const name of ['potion_altar_visual', 'snowcave/shop_visual', 'coalmine/oiltank_4_background'])
    expect(page('main', 'data/biome_impl/' + name + '.png')).toEqual(art);
  expect(art.bytes).toBe('shelfaltarshelf2tank'.length);
  expect(page('main', 'data/materials_gfx/rock_hard_border.png').bytes).toBe('repair'.length);
  expect(page('main', 'data/biome_impl/mountain/left_stub_edge.png').bytes).toBe('backdropedge'.length);
  expect(page('main', 'data/wang_tiles/crypt.png').bytes).toBe('crypt'.length);
  for (const name of ['crypt.png', 'winter_caves_2.png'])
    expect(page('wang_tiles', name)).toEqual(page('main', 'data/wang_tiles/' + name));
});

it('packs one lossless background per file and preserves transparent PNG overrides', async () => {
  const { default: sharp } = await import('sharp');
  const root = await fixture(), dir = resolve(root, 'public/biome_bg');
  const opaque = await readFile('public/biome_bg/background_coalmine.png');
  const translucent = await sharp({ create: { width: 64, height: 64, channels: 4,
    background: { r: 70, g: 90, b: 20, alpha: 0.5 } } }).png().toBuffer();
  await writeFile(resolve(dir, 'opaque.png'), opaque);
  await writeFile(resolve(dir, 'alpha.png'), translucent);
  const prepared = await buildRuntimeAssets(root);
  const manifest = prepared.manifests.biome_backgrounds;
  const index: RuntimeAssetIndex = JSON.parse(prepared.assets.get(manifest.file)!.toString());
  expect(Object.keys(index.entries)).toEqual(['alpha.png', 'opaque.webp']);
  expect(index.pages).toHaveLength(1);
  const page = prepared.assets.get(index.pages[0].file)!;
  expect(page.length).toBeLessThan(opaque.length + translucent.length);
  const read = (name: string) => {
    const [, start, length] = index.entries[name];
    return page.subarray(start, start + length);
  };
  expect(read('alpha.png')).toEqual(translucent);
  const pixels = (bytes: Buffer) => sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const [before, after] = await Promise.all([pixels(opaque), pixels(read('opaque.webp'))]);
  expect(after.info).toMatchObject({ width: before.info.width, height: before.info.height, channels: 4 });
  expect(after.data.equals(before.data)).toBe(true);
  expect(await readFile(resolve(dir, 'opaque.png'))).toEqual(opaque);
});

it('shares every terrain and scene range with the ordinary game index without dropping unrelated files', async () => {
  const root = await fixture();
  const wanted = [
    'data/biome_impl/mountain/left_entrance_bottom.png',
    'data/biome_impl/temple/altar_right_extra.png',
    'data/biome_impl/temple/shop_second_row_visual.png',
    'data/biome_impl/overworld/essence_altar_visual.png',
    'data/biome_impl/spliced/lavalake_pit_bottom.png',
    'data/biome_impl/coalmine/other.lua',
    'data/weather_gfx/background_cave_02.png',
    'data/materials_gfx/rock_hard_border.png',
    'data/wang_tiles/extra_layers/other.lua',
    'data/pixel_scenes/general/cauldron.png',
    'data/materials.xml',
  ].sort();
  const all = [...wanted, 'data/items_gfx/wands/test.png', 'data/entities/player.xml'].sort();
  await archive(root, 'main', Object.fromEntries(all.map(name => [name, name])));
  const built = await buildRuntimeAssets(root);
  const read = (key: string): RuntimeAssetIndex =>
    JSON.parse(built.assets.get(built.manifests[key].file)!.toString());
  const main = read('main'), render = read('render');
  expect(Object.keys(main.entries)).toEqual(all);
  expect(Object.keys(render.entries)).toEqual(wanted);
  expect(render.pages).toEqual(main.pages);
  for (const name of wanted) expect(render.entries[name]).toEqual(main.entries[name]);
  const plugin = dataArchivesPlugin(root);
  const code = await (plugin.load as Function).call({ addWatchFile() {} }, '\0virtual:noitamap-asset-pages');
  const warm = new Function(code.replaceAll('export const', 'const') + '\nreturn warmPages.map(p => p.file)')();
  const shelf = new Function(code.replaceAll('export const', 'const') + '\nreturn templeShelfPng')();
  expect(Buffer.from(shelf, 'base64').toString()).toBe('data/biome_impl/temple/shop_second_row_visual.png');
  expect(warm).toContain(built.manifests.render.file);
  expect(warm).not.toContain(built.manifests.main.file);
});
