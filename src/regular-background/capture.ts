import type { TileInvalidatedEvent } from 'openseadragon';
import { getTileData } from '../data_sources/tile_data';
import { backdropCells, chunk, firstLevel, nativeLevel, regularCaptureColumn, worldRows } from './tiles';

/** Materialize the published background in OSD's static tile cache before
 * the first draw. Preserve the original URL, version checks and tile order. */
export function installRegularBackground(osd: any, sources: { tileSource: any }[], onFailure: () => void) {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' ||
    typeof createImageBitmap !== 'function' || !sources.length) return;
  const columns = new Map<string, number>();
  let worker: Worker;
  try {
    for (const entry of getTileData('dynamic-main-branch'))
      columns.set(entry.url.replace(/\.dzi$/, '_files/'), regularCaptureColumn(entry));
    if (sources.some(({ tileSource: s }) => !columns.has(s.tilesUrl) || s.maxLevel !== nativeLevel)) return;
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  } catch { return; }
  // One pixel per biome cell at the smallest level. Preserve all positions,
  // including the two-pixel gutters and the shared outer capture columns.
  for (const { tileSource } of sources) tileSource.minLevel = firstLevel;
  let id = 0, closed = false, grid: string | undefined;
  const active = new Map<number, (bitmap?: ImageBitmap) => void>();
  const close = () => {
    if (closed) return;
    closed = true;
    osd.__regularBackground = false;
    osd.removeHandler('tile-invalidated', render);
    osd.removeHandler('map-change-start', close);
    osd.removeHandler('before-destroy', close);
    worker.terminate();
    for (const finish of active.values()) finish();
    active.clear();
  };
  const fail = () => {
    if (closed) return;
    close();
    onFailure();
  };
  worker.onerror = worker.onmessageerror = fail;
  worker.onmessage = ({ data }) => {
    if (data.grid) { grid = data.grid; return; }
    if (data.error) { fail(); return; }
    const resolve = active.get(data.id);
    if (resolve) resolve(data.bitmap);
    else data.bitmap?.close();
  };

  async function render(event: TileInvalidatedEvent) {
    const { tile, tiledImage } = event;
    const source = tiledImage.source as any;
    const column = columns.get(source.tilesUrl);
    if (closed || column === undefined || !source.__staticBackground || source.__bakedDzi) return;
    // Dedicated capture hosts can migrate independently, one PW at a time.
    if (/^\?v=regular-bg-v1-\d+$/.test(source.queryParams)) return;
    const { level, x, y } = tile;
    const bounds = source.getTileBounds(level, x, y, true);
    const width = Math.ceil(bounds.width), height = Math.ceil(bounds.height);
    if (level < firstLevel || y * chunk + height < worldRows * 2 ** (level - firstLevel)) return;
    const address = { level, x, y, column };
    if (grid && !backdropCells(grid, address, width, height, true).length) return;
    try {
      const blob = await event.getData('rasterBlob');
      if (await event.outdated() || closed) return;
      const key = ++id;
      let timer: ReturnType<typeof setTimeout>;
      const image = await new Promise<ImageBitmap | undefined>((resolve, reject) => {
        timer = setTimeout(() => reject(Error('Background worker timed out')), 30_000);
        active.set(key, resolve);
        worker.postMessage({ id: key, blob, width, height, tile: address });
      }).finally(() => { clearTimeout(timer); active.delete(key); });
      if (!image) { event.resetData(); return; }
      if (await event.outdated() || closed) { image.close(); return; }
      await event.setData(image, 'imageBitmap');
    } catch {
      event.resetData();
      fail();
    }
  }
  osd.addHandler('tile-invalidated', render);
  osd.addHandler('map-change-start', close);
  osd.addHandler('before-destroy', close);
  osd.__regularBackground = true;
}
