import { normalizePath, type Plugin, type ResolvedConfig } from "vite";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { archiveFiles, buildRuntimeAssets, type RuntimeAssetIndex } from './runtime-assets.ts';
import { addWangPage } from './packed-wang.ts';
import { createBuildCache } from './vite-build-cache.ts';

export const createRuntimeAssetInputs = (root: string) =>
  createBuildCache(async () => addWangPage(await buildRuntimeAssets(root)));

// A restored regular world needs four backdrop PNGs. Search and the marker
// cards also share one small bestiary icon. The nine eye images
// currently come from public/data. Keep archive overrides authoritative if
// they appear in a future game build, including explicit misses otherwise.
export function openingArt(index: RuntimeAssetIndex) {
  const names = [
    'data/ui_gfx/animal_icons/wand_ghost.png',
    ...['left_stub', 'left_entrance_below', 'right', 'right_stub'].map(part =>
      'data/biome_impl/mountain/' + part + '_background.png'),
    ...['E1', 'W1', 'E2', 'W2', 'E3', 'W3', 'E4', 'W4', 'E5'].map(key =>
      'data/secret_messages/eye_message_' + key + '.png'),
  ];
  const main: RuntimeAssetIndex = { version: 1, entries: {}, pages: [] };
  const missing: string[] = [];
  for (const name of names) {
    const range = index.entries[name];
    if (!range) { missing.push(name); continue; }
    const [page, offset, length] = range;
    const descriptor = index.pages[page];
    let id = main.pages.indexOf(descriptor);
    if (id < 0) id = main.pages.push(descriptor) - 1;
    main.entries[name] = [id, offset, length];
  }
  return { main, missing };
}

/** The exact shipped ZIP bytes define freshness; a cached archive needs no
 * network validation. Keep one stable CacheStorage entry per physical URL. */
export function dataArchivesPlugin(root: string, inputs = createRuntimeAssetInputs(root)): Plugin {
  let config: ResolvedConfig;
  let devAssets: Map<string, Buffer> | undefined;
  const name = "virtual:noitamap-data-archives",
    id = "\0" + name;
  const pagesName = 'virtual:noitamap-asset-pages', pagesId = '\0' + pagesName;
  const edgesName = 'virtual:noitamap-cavern-edges', edgesId = '\0' + edgesName;
  const paths = Object.entries(archiveFiles).map(([key, file]) => [
    key,
    normalizePath(resolve(root, "public", file)),
  ]);
  const backgrounds = normalizePath(resolve(root, "public", "biome_bg"));
  return {
    name: "noitamap-data-archives",
    configResolved(value) { config = value; },
    buildStart() {
      if (!config?.isWorker) inputs.invalidate();
      // In dev, Vite treats load()'s watched paths as module dependencies.
      // A directory is not importable. Register it outside the module load
      // to retain new/deleted-image watching without creating a bogus import.
      this.addWatchFile(backgrounds);
    },
    resolveId(source) {
      if (source === name) return id;
      if (source === pagesName) return pagesId;
      if (source === edgesName) return edgesId;
    },
    async load(source) {
      if (source === edgesId) {
        const { buildCavernEdges } = await import('./cavern-edges.ts');
        const sheet = await buildCavernEdges(root, file => this.addWatchFile(file));
        return 'export default ' + JSON.stringify(sheet);
      }
      if (source === pagesId) {
        for (const [, path] of paths) this.addWatchFile(path);
        const prepared = await inputs.read();
        if (config?.command === 'serve') devAssets = prepared.assets;
        const index = (group: string): RuntimeAssetIndex =>
          JSON.parse(prepared.assets.get(prepared.manifests[group].file)!.toString());
        const main = index('main'), art = openingArt(main), backgrounds = index('biome_backgrounds');
        // Older Daily tiles need just this tiny PNG. Keep the bytes from
        // data.zip inline so the repair can skip both the index and its page.
        const [page, start, length] = main.entries['data/biome_impl/temple/shop_second_row_visual.png'] ?? [];
        const shelf = length ? prepared.assets.get(main.pages[page].file)!.toString('base64', start, start + length) : '';
        const manifests = Object.values(prepared.manifests).filter(page =>
          page !== prepared.manifests.cards && (!prepared.manifests.render || page !== prepared.manifests.main));
        const ordered = new Map([...manifests, ...prepared.warmPages].map(page => [page.file, page]));
        const warm = [...ordered.values()], packed = prepared.wang;
        const pages = warm.filter(page => !packed?.replaced.has(page.file)).map(page => {
          const { indexed, ...original } = page;
          return indexed
            ? `(typeof DecompressionStream === 'function' ? ${JSON.stringify(indexed.page)} : ${JSON.stringify(original)})`
            : JSON.stringify(page);
        });
        if (packed) {
          // Emit common descriptors only once. Older browsers warm the PNGs
          // they will actually use instead of storing both representations.
          const at = warm.findIndex(page => packed.replaced.has(page.file));
          const original = warm.filter(page => packed.replaced.has(page.file));
          pages.splice(at < 0 ? pages.length : at, 0,
            `...(typeof DecompressionStream === 'function' ? ${JSON.stringify(packed.index.pages)} : ${JSON.stringify(original)})`);
        }
        return `export const templeShelfPng = ${JSON.stringify(shelf)};\nexport const openingAssets = ${JSON.stringify({ ...art, backgrounds })};\nexport const assetManifests = ${JSON.stringify(prepared.manifests)};\nexport const warmPages = /* @__PURE__ */ (() => [${pages.join(',')}])();`;
      }
      if (source !== id) return;
      // Hash these small standalone downloads independently of data.zip. The
      // browser receives only this manifest and never hashes/downloads the ZIP
      // merely to check a background image's freshness.
      const backgroundPaths = (
        await readdir(backgrounds, { withFileTypes: true })
      )
        .filter((entry) => entry.isFile() && /\.png$/i.test(entry.name))
        .map((entry) => [entry.name, normalizePath(resolve(backgrounds, entry.name))])
        .sort(([a], [b]) => a.localeCompare(b));
      const hashEntries = (entries: string[][]) =>
        Promise.all(
          entries.map(async ([key, path]) => {
            this.addWatchFile(path);
            return [
              key,
              createHash("sha256")
                .update(await readFile(path))
                .digest("hex"),
            ];
          }),
        );
      const [entries, backgroundEntries] = await Promise.all([
        hashEntries(paths),
        hashEntries(backgroundPaths),
      ]);
      return `export const archiveRevisions = ${JSON.stringify(Object.fromEntries(entries))};\nexport const biomeBackgroundRevisions = ${JSON.stringify(Object.fromEntries(backgroundEntries))};`;
    },
    async generateBundle() {
      // The outer build publishes these shared URLs once. Emitting every page
      // again from each nested worker needlessly duplicates large buffers.
      if (config?.isWorker) return;
      // Deploy pages before migrating the runtime loader in a separate change.
      // Today's dev manifest does not trigger extraction or change startup.
      const { assets } = await inputs.read();
      for (const [fileName, source] of assets) this.emitFile({ type: 'asset', fileName, source });
    },
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
        const prefix = `${config.base}game-assets/`;
        if (!pathname.startsWith(prefix)) return next();
        try {
          // Hash/extract during manifest preparation, not on every page GET.
          const assets = devAssets ??= (await inputs.read()).assets;
          const file = `game-assets/${pathname.slice(prefix.length)}`;
          const bytes = assets.get(file);
          if (!bytes) { res.statusCode = 404; res.end(); return; }
          res.setHeader('Content-Type', file.endsWith('.json') ? 'application/json' : 'application/octet-stream');
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('Content-Length', bytes.length);
          res.end(req.method === 'HEAD' ? undefined : bytes);
        } catch (error) { next(error); }
      });
    },
    hotUpdate({ file }) {
      file = normalizePath(file);
      const archiveChanged = paths.some(([, path]) => path === file);
      if (
        !archiveChanged &&
        !(dirname(file) === backgrounds && /\.png$/i.test(file))
      )
        return;
      devAssets = undefined;
      inputs.invalidate();
      const { moduleGraph, hot } = this.environment;
      const module = moduleGraph.getModuleById(id);
      if (module) moduleGraph.invalidateModule(module);
      const pages = moduleGraph.getModuleById(pagesId);
      if (pages) moduleGraph.invalidateModule(pages);
      hot.send({ type: "full-reload", path: "*" });
      return [];
    },
  };
}
