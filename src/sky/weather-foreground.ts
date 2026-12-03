import type { MatteRect } from './matte';

declare const OpenSeadragon: any;

function isTerrainSource(source: any) {
  return source && (source.readWeatherTerrain || source.__bakedDzi || source.__instantTerrain ||
    source.__glTerrain || source.__biomeComposite);
}

export function isWeatherForeground(source: any) {
  return !!(isTerrainSource(source) || source?.__pixelScenes);
}

/** Read the same foreground as the viewer, including its bake revision and
 * DZI overlaps. Never sample the opaque capture, biome backdrops, or POI pins. */
async function readTile(osd: any, source: any, level: number, x: number, y: number, signal: AbortSignal) {
  const src = source.getTileUrl(level, x, y);
  const postData = source.getTilePostData?.(level, x, y);
  const key = source.getTileHashKey(level, x, y, src, null, postData);
  const record = osd.tileCache?.getCacheRecord(key);
  const cached = await record?.getDataAs(undefined, false);
  if (cached) return cached;
  signal.throwIfAborted();
  return new Promise<any>((resolve, reject) => {
    const job = new OpenSeadragon.ImageJob({
      source, src, postData, tile: { level, x, y }, crossOriginPolicy: 'Anonymous', timeout: 8000,
      callback(done: any) {
        signal.removeEventListener('abort', abort);
        if (done.data) resolve(done.data);
        else reject(new Error(done.errorMsg || 'Weather terrain tile unavailable'));
      },
    });
    const abort = () => job.abort();
    signal.addEventListener('abort', abort, { once: true });
    job.start();
  });
}

export async function weatherForeground(viewer: any, rect: MatteRect, signal: AbortSignal): Promise<ImageBitmap | undefined> {
  const osd = viewer.viewer ?? viewer;
  const right = rect.x + rect.width * rect.step, bottom = rect.y + rect.height * rect.step;
  let canvas: OffscreenCanvas | undefined;
  let hasTerrainSource = false;
  function draw(image: CanvasImageSource, x: number, y: number, w: number, h: number) {
    canvas ??= new OffscreenCanvas(rect.width, rect.height);
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, (x - rect.x) / rect.step, (y - rect.y) / rect.step, w / rect.step, h / rect.step);
  }
  for (let i = 0; i < osd.world.getItemCount(); i++) {
    signal.throwIfAborted();
    const item = osd.world.getItemAt(i), source = item.source;
    if (!isWeatherForeground(source)) continue;
    if (isTerrainSource(source)) hasTerrainSource = true;
    const b = item.getBoundsNoRotate(true);
    if (b.x >= right || b.y >= bottom || b.x + b.width <= rect.x || b.y + b.height <= rect.y) continue;
    if (source.readWeatherTerrain) {
      const image = await source.readWeatherTerrain(rect, signal);
      if (image) {
        try { signal.throwIfAborted(); draw(image, rect.x, rect.y, right - rect.x, bottom - rect.y); }
        finally { image.close(); }
      }
      continue;
    }
    if (source.__biomeComposite && source.image) {
      draw(source.image, b.x, b.y, b.width, b.height);
      continue;
    }
    const pixelSize = b.width / source.dimensions.x;
    const level = Math.max(source.minLevel, Math.min(source.maxLevel,
      source.maxLevel - Math.floor(Math.log2(rect.step / pixelSize))));
    const unit = pixelSize / source.getLevelScale(level);
    const tileW = unit * source.getTileWidth(level), tileH = unit * source.getTileHeight(level);
    const cols = source.getNumTiles(level);
    const x1 = Math.min(cols.x, Math.ceil((right - b.x) / tileW));
    const y1 = Math.min(cols.y, Math.ceil((bottom - b.y) / tileH));
    for (let y = Math.max(0, Math.floor((rect.y - b.y) / tileH)); y < y1; y++) {
      for (let x = Math.max(0, Math.floor((rect.x - b.x) / tileW)); x < x1; x++) {
        if (!source.tileExists(level, x, y)) continue;
        signal.throwIfAborted();
        const data = await readTile(osd, source, level, x, y, signal);
        const bitmap = data instanceof Blob ? await createImageBitmap(data) : undefined;
        try {
          signal.throwIfAborted();
          const tile = source.getTileBounds(level, x, y);
          draw(bitmap ?? data.canvas ?? data, b.x + tile.x * b.width, b.y + tile.y * b.width,
            tile.width * b.width, tile.height * b.width);
        } finally { bitmap?.close(); }
      }
    }
  }
  if (!hasTerrainSource) throw new Error('Waiting for seed terrain');
  return canvas?.transferToImageBitmap();
}
