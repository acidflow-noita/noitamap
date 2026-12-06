import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import sharp from 'sharp';
import { build, type Plugin } from 'vite';
import tileSources from '../src/data/tilesources.json';
import { painterFromArchive } from '../src/sky/art';
import { paintSkyOverview, skyOverviewRect } from '../src/sky/overview';
import { startingSky } from '../src/sky/start-state';

/** Inline the small biome grids and the game's biome-only generator in the map HTML. */
export function openingMapPlugin(root: string, engine: string): Plugin {
  let bundle: Promise<string> | undefined;
  async function compile() {
    const { loadPNG } = await import(pathToFileURL(resolve(engine, 'png_sanitizer.js')).href);
    const modes = [
      ['dynamic-main-branch', 'biome_map', 'regular'],
      ['new-game-plus-dynamic-main-branch', 'biome_map_newgame_plus', 'ng-plus'],
      ['nightmare-dynamic-main-branch', 'biome_map_nightmare', 'nightmare'],
    ] as const;
    const images = await Promise.all(modes.map(([, file]) => loadPNG('../data/biome_maps/' + file + '.png', { bitmap: false })));
    // A clear frame from the game's palette keeps the captured mountain silhouettes
    // legible. The live sky supplies the requested seed's weather and time of day.
    const daylight = startingSky(1, 0, new Date(0), false, 0);
    const artwork = Uint8Array.from(await readFile(resolve(root, 'src/sky/sky-art.bin'))).buffer;
    const skies = await Promise.all(modes.map(async ([,, mode]) => {
      const { width, height } = skyOverviewRect;
      const capture = await readFile(resolve(root, 'src/sky/' + mode + '-sky-overview.bin'));
      const paint = await painterFromArchive(artwork, daylight, [], mode);
      const pixels = paintSkyOverview(gunzipSync(capture), paint);
      return sharp(pixels, { raw: { width, height, channels: 4 } }).removeAlpha()
        .resize(width / 4, height / 4).png({ palette: true, colours: 48 }).toBuffer();
    }));
    const ids = new Map<number, number>();
    const layouts = modes.map(([map], index) => {
      const { width, height, data } = images[index];
      const cells = Buffer.alloc(width * height);
      for (let i = 0; i < cells.length; i++) {
        const rgb = (data[i * 4] << 16) | (data[i * 4 + 1] << 8) | data[i * 4 + 2];
        const id = rgb === 0x000040 ? 0x000042 : rgb;
        if (!ids.has(id)) ids.set(id, ids.size);
        cells[i] = ids.get(id)!;
      }
      const worlds = tileSources[map].map(entry => {
        const { TopLeft, Size } = JSON.parse(entry.dziContent).Image;
        return [Number(TopLeft.X), Number(TopLeft.Y), Number(Size.Width), Number(Size.Height)];
      });
      return [map, { width, height, cells: cells.toString('base64'), worlds,
        sky: 'data:image/png;base64,' + skies[index].toString('base64') }];
    });
    if (ids.size > 256) throw Error('Opening biome atlas exceeded its indexed palette');
    const { createBiomeColorLookup } = await import(pathToFileURL(resolve(engine, 'image_processing.js')).href);
    const [, colors] = await createBiomeColorLookup('../data/biome_maps/biome_map_foreground.png');
    const output = await build({
      root, configFile: false, publicDir: false, logLevel: 'error',
      resolve: { alias: { 'noita-telescope': engine } },
      define: {
        __OPENING_LAYOUTS__: JSON.stringify(Object.fromEntries(layouts)),
        __OPENING_IDS__: JSON.stringify([...ids.keys()]),
        __OPENING_COLORS__: JSON.stringify(colors),
      },
      build: {
        write: false, minify: true, target: 'es2022',
        lib: { entry: resolve(root, 'src/opening-map.ts'), formats: ['es'] },
        rolldownOptions: { external: /^node:/, treeshake: { moduleSideEffects: false } },
      },
    });
    const result = Array.isArray(output) ? output[0] : output;
    if (!('output' in result)) throw Error('Opening map bundle was not generated');
    const [chunk] = result.output;
    if (chunk.type !== 'chunk' || chunk.imports.length || chunk.dynamicImports.length || chunk.exports.length)
      throw Error('Opening map must paint without requesting another module');
    return '(() => {' + chunk.code + '})();';
  }
  return {
    name: 'opening-biome-map',
    configureServer(server) {
      server.watcher.on('change', () => { bundle = undefined; });
    },
    transformIndexHtml: {
      order: 'post',
      async handler(html) {
        const marker = '<!-- opening-biome-map -->';
        if (!html.includes(marker)) return html;
        bundle ??= compile();
        const code = await bundle;
        return html.replace(marker, () => '<script data-cfasync="false">' + code + '</script>');
      },
    },
  };
}
