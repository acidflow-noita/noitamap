import { chunk, firstLevel, hellTemples, includesTemple, overlap } from './tiles';
import { templeOverviewWorld } from './overview';

// Levels 9–12 share a 10 KB sheet of the exact changed cells. Copy the
// original tile once, including its DZI gutters, without a pixel readback.
function stampPreview(base: HTMLCanvasElement, sheet: HTMLImageElement, world: number, tile: any) {
  const canvas = document.createElement('canvas');
  canvas.width = base.width;
  canvas.height = base.height;
  const ctx = canvas.getContext('2d');
  if (!ctx || ctx.isContextLost?.()) return;
  ctx.drawImage(base, 0, 0);
  const size = 2 ** (tile.level - firstLevel);
  const left = Math.max(0, tile.x * chunk - overlap), top = Math.max(0, tile.y * chunk - overlap);
  for (const [i, t] of hellTemples.entries()) {
    ctx.drawImage(sheet, (world * 6 + i * 3) * size, (size - 2) * 3, t.w * size, t.h * size,
      t.x * size - left, t.y * size - top, t.w * size, t.h * size);
  }
  return ctx;
}

/** The same DZI address can show either the loading art or the plain Hell
 * backdrop under live terrain. Never mutate an OSD cache record, wait for a
 * preview download, or draw both copies of the stone at fractional zoom. */
export function showLoadingTemples(viewer: any) {
  const drawer = viewer.drawer;
  if (drawer?.getType?.() !== 'canvas' || !drawer.getDataToDraw) return;
  const original = drawer.getDataToDraw;
  const variants = new WeakMap<object, HTMLImageElement>();
  const copies = new WeakMap<object, { base: HTMLCanvasElement; ctx: CanvasRenderingContext2D }>();
  const pending = new Set<HTMLImageElement>();
  let sheet: HTMLImageElement | undefined, failed = false;
  let closed = false;
  function finish() {
    if (closed) return;
    closed = true;
    // Do not leave an unanswered preview competing with live map tiles.
    for (const image of pending) image.removeAttribute('src');
    pending.clear();
    if (drawer.getDataToDraw === select) drawer.getDataToDraw = original;
    viewer.world.removeHandler('add-item', added);
    viewer.removeHandler('before-destroy', finish);
    viewer.removeHandler('map-change-start', finish);
    viewer.removeHandler('terrain-ready', finish);
  }
  function added({ item }: any) {
    const s = item.source;
    if (s?.__bakedDzi || s?.__bakedBust || s?.__biomeComposite || s?.__glTerrain || s?.__instantTerrain)
      finish();
  }
  function select(this: any, tile: any) {
    const normal = original.call(this, tile);
    const item = tile.tiledImage, source = item?.source;
    if (!normal || closed || !source?.__staticBackground || !includesTemple(tile)) return normal;
    // A separate background pass is the first frame of the GPU compositor.
    // In the single-canvas path the same check is used by scene artwork.
    if (this !== drawer || viewer.world._items.some((i: any) =>
      i.source?.canPresentTerrain?.() || i.source?.__bakedDzi || i.source?.__biomeComposite)) {
      finish();
      return normal;
    }
    const image = variants.get(tile);
    if (image) {
      return image.complete && image.naturalWidth === normal.canvas.width && image.naturalHeight === normal.canvas.height
        ? { canvas: image } : normal;
    }
    // Pinned overviews cover the entire world, even when both temples are
    // far outside the camera. Never request extras for a Mines opening.
    const area = item.getDrawArea(), cols = source.width / chunk;
    if (!area || !hellTemples.some(t => area.x * cols < t.x + t.w && (area.x + area.width) * cols > t.x &&
        area.y * cols < t.y + t.h && (area.y + area.height) * cols > t.y)) return normal;
    const world = tile.level >= 9 && tile.level <= 12 ? templeOverviewWorld(source) : undefined;
    if (world !== undefined && !failed) {
      if (!sheet) {
        const image = sheet = new Image();
        pending.add(image);
        image.decoding = 'async';
        image.onload = image.onerror = () => {
          pending.delete(image);
          failed = image.naturalWidth !== 288 || image.naturalHeight !== 90;
          if (!closed) viewer.forceRedraw();
        };
        image.src = new URL('./overview/temples.webp', import.meta.url).href;
      }
      if (pending.has(sheet)) return normal;
      const copy = copies.get(tile);
      if (copy && copy.base === normal.canvas && !copy.ctx.isContextLost?.()) return copy.ctx;
      try {
        const ctx = stampPreview(normal.canvas, sheet, world, tile);
        if (ctx) {
          copies.set(tile, { base: normal.canvas, ctx });
          ctx.canvas.addEventListener('contextlost', () => copies.delete(tile), { once: true });
          return ctx;
        }
      } catch { /* A discarded surface can use the published tile. */ }
      failed = true;
    }
    const variant = new Image();
    variants.set(tile, variant);
    pending.add(variant);
    variant.crossOrigin = 'anonymous';
    variant.decoding = 'async';
    variant.onload = () => { pending.delete(variant); if (!closed) viewer.forceRedraw(); };
    variant.onerror = () => pending.delete(variant);
    variant.src = source.tilesUrl + 'temples/' + tile.level + '/' + tile.x + '_' + tile.y + '.webp' + source.queryParams;
    return normal;
  }
  drawer.getDataToDraw = select;
  viewer.world.addHandler('add-item', added);
  viewer.addHandler('map-change-start', finish);
  viewer.addHandler('before-destroy', finish);
  viewer.addHandler('terrain-ready', finish);
  return finish;
}
