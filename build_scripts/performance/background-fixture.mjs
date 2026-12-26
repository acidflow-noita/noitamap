import { readFile } from 'node:fs/promises';

export function tileDimensions(source, level, x, y) {
  if (![level, x, y].every(Number.isSafeInteger) || level < 0 || level > source.max || x < 0 || y < 0) return;
  const divisor = 2 ** (source.max - level);
  const width = Math.ceil(source.width / divisor), height = Math.ceil(source.height / divisor);
  const { tile, overlap } = source;
  if (x * tile >= width || y * tile >= height) return;
  const span = (size, i) => Math.min(size, (i + 1) * tile + overlap) - Math.max(0, i * tile - overlap);
  return [span(width, x), span(height, y)];
}

/** The GPU drawer must see actual DZI edge sizes. A uniform full tile at a
 * cropped edge silently disables the accelerated path for the entire run.
 * Derive and encode all shapes before opening the browser or starting clocks. */
export async function backgroundFixture(input, published = false) {
  // The packaged benchmark imports this module, but only a local
  // synthetic run needs the application dependencies and source catalogue.
  const [{ default: sharp }, data] = await Promise.all([
    import('sharp'), readFile(new URL('../../src/data/tilesources.json', import.meta.url), 'utf8'),
  ]).catch(error => {
    if (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'ENOENT')
      throw Error('--background-fixture requires a source checkout with sharp installed and src/data/tilesources.json.');
    throw error;
  });
  const catalogue = JSON.parse(data);
  const sources = catalogue['dynamic-main-branch'].map(({ url, dziContent, versionHint }) => {
    const { Size, TileSize, Overlap } = JSON.parse(dziContent).Image;
    const width = Number(Size.Width), height = Number(Size.Height);
    const { pathname, origin } = new URL(url);
    return { root: pathname.replace(/\.dzi$/, '_files/'), origin, versionHint, width, height,
      tile: Number(TileSize), overlap: Number(Overlap), max: Math.ceil(Math.log2(Math.max(width, height))) };
  });
  const image = sharp(input);
  const { width, height } = await image.metadata();
  const shapes = new Map();
  const key = (w, h) => w + 'x' + h;
  // The last incomplete tile can also shorten the overlap of its neighbor.
  const edges = n => new Set([0, 1, n - 2, n - 1].filter(i => i >= 0 && i < n));
  for (const source of sources) for (let level = 0; level <= source.max; level++) {
    const span = source.tile * 2 ** (source.max - level);
    for (const x of edges(Math.ceil(source.width / span))) for (const y of edges(Math.ceil(source.height / span))) {
      const [w, h] = tileDimensions(source, level, x, y);
      if (shapes.has(key(w, h))) continue;
      if (width < w || height < h) throw Error('The synthetic WebP must cover at least ' + w + ' by ' + h + ' pixels');
      shapes.set(key(w, h), width === w && height === h ? input :
        await image.clone().extract({ left: 0, top: 0, width: w, height: h }).webp({ lossless: true, effort: 0 }).toBuffer());
    }
  }
  const headers = { 'access-control-allow-origin': '*' };
  return raw => {
    const { origin, pathname } = new URL(raw);
    if (pathname.endsWith('.webp')) {
      const source = sources.find(s => pathname.startsWith(s.root));
      if (!source) return { body: input, headers, contentType: 'image/webp' };
      const m = /^(?:temples\/)?(\d+)\/(\d+)_(\d+)\.webp$/.exec(pathname.slice(source.root.length));
      const size = m && tileDimensions(source, Number(m[1]), Number(m[2]), Number(m[3]));
      const body = size && shapes.get(key(...size));
      return body ? { body, headers, contentType: 'image/webp' } : { status: 404, headers };
    }
    if (pathname.endsWith('.txt')) {
      const hint = published && pathname === '/currentVersion.txt' && sources.find(s => s.origin === origin)?.versionHint;
      return { body: hint || (pathname.includes('previous') ? '876311' : '876312'), headers };
    }
    return { status: 204, headers };
  };
}
