import type { Tile, TileInvalidatedEvent, Viewer } from 'openseadragon';
import type { Bounds, Pack } from './rules';
import { fillReferenceSky } from './reference-pixels';

const overview = new URL('./reference-overview.webp', import.meta.url).href;
let preview: HTMLImageElement | undefined;

/** Overlap the Demo board with session startup. Never load it for a Daily. */
export function warmDemoBoard() {
  if (preview) return;
  const image = preview = new Image();
  image.crossOrigin = 'anonymous';
  image.onerror = () => { preview = undefined; };
  image.src = overview;
  void image.decode?.().catch(() => {});
}

async function loadDetailSky() {
  const [{ referenceSky }, art] = await Promise.all([
    import('./reference-sky'),
    fetch(new URL('../sky/sky-art.bin', import.meta.url), { signal: AbortSignal.timeout(4000) }),
  ]);
  if (!art.ok) throw Error('Reference sky unavailable');
  return referenceSky(art);
}

type Paint = Awaited<ReturnType<typeof loadDetailSky>>;
async function loadOpeningSky(url: URL, step: number): Promise<Paint> {
  const response = await fetch(url, { signal: AbortSignal.timeout(2500) });
  if (!response.ok) throw Error('Reference sky unavailable');
  const image = await createImageBitmap(await response.blob());
  const canvas = document.createElement('canvas');
  canvas.width = 36352 / step;
  canvas.height = 32256 / step;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.imageSmoothingEnabled = false;
  try { context.drawImage(image, 0, 0, canvas.width, canvas.height); } finally { image.close(); }
  return async ({ x, y, step, width, height }) =>
    context.getImageData((x + 17920) / step, (y + 31744) / step, width, height).data;
}

// Request only the scale the camera uses. Share successful decodes between rounds.
const layers = new Map<number, Promise<Paint>>();
function skyAt(step: number) {
  const key = step >= 16 ? step : 0;
  let pending = layers.get(key);
  if (!pending) {
    pending = key >= 64 ? loadOpeningSky(new URL('./reference-sky-64.webp', import.meta.url), step)
      : key === 32 ? loadOpeningSky(new URL('./reference-sky-32.webp', import.meta.url), step)
      : key === 16 ? loadOpeningSky(new URL('./reference-sky-16.webp', import.meta.url), step)
      : loadDetailSky();
    layers.set(key, pending);
    pending.catch(() => layers.delete(key));
  }
  return pending;
}

export function referenceLayer(bounds: Bounds, map: NonNullable<Pack['map']>, root: string) {
  // Practice packs and unrelated captures have their own pixels and origins.
  const fixed = root === 'https://guessr-map.sage-data.xyz/map_files/';
  const daily = /^https:\/\/[a-f0-9]{8}\.noitaguessr-map\.pages\.dev\/map_files\/$/.test(root);
  if (!(fixed || daily) ||
      bounds.x !== -17920 || bounds.y !== -31744 || bounds.width !== 36352 || bounds.height !== 73728 ||
      map.width !== bounds.width || map.height !== bounds.height ||
      map.maxLevel !== 17 || map.tileSize !== 512 || map.overlap !== 2) return;

  const level = fixed ? 11 : 9;
  const lateSky = new WeakMap<Tile, Uint8ClampedArray>();
  const offset = (n: number) => n * map.tileSize - (n ? map.overlap : 0);
  const skyStep = (tile: Tile) => {
    if (fixed && tile.level === level) return 0;
    const step = 2 ** (map.maxLevel - tile.level);
    return bounds.y + offset(tile.y) * step < 512 ? step : 0;
  };
  return {
    level, overview: fixed ? overview : undefined,
    schedule(viewer: Viewer) {
      // With OSD's default half-pixel threshold, a level at full opacity
      // already has a finer drawable level. Keep cached parents, but fetch
      // only the overview and the finest visible level for a cold camera.
      const skipped = new WeakSet<Tile>();
      let parent = false;
      viewer.addHandler('update-level', event => { parent = Number(event.opacity) === 1; });
      viewer.addHandler('update-tile', ({ tile }) => {
        if (tile.level === level || tile.level === map.maxLevel || tile.loaded || tile.loading) return;
        if (parent && tile.exists) {
          skipped.add(tile);
          tile.exists = false;
        } else if (!parent && skipped.delete(tile)) {
          // Never revive tiles that actually failed. Those have a separate retry path.
          tile.exists = true;
        }
      });
    },
    get decodedOverview() {
      return fixed && preview?.complete && preview.naturalWidth === 568 && preview.naturalHeight === 1152
        ? preview : undefined;
    },
    // Only the archived map can use our single pre-painted tile. Daily,
    // multiplayer and replay boards keep the exact deployment's own terrain.
    sizes: fixed ? {
      getTileWidth: (z: number) => z === level ? 568 : map.tileSize,
      getTileHeight: (z: number) => z === level ? 1152 : map.tileSize,
    } : {},
    prepare(tile: Tile) {
      const step = skyStep(tile);
      if (step) void skyAt(step);
    },
    async sky(event: TileInvalidatedEvent) {
      const tile = event.tile;
      const step = skyStep(tile);
      if (!step) return;
      const x = bounds.x + offset(tile.x) * step, y = bounds.y + offset(tile.y) * step;
      try {
        const ctx: CanvasRenderingContext2D = await event.getData('context2d');
        const { width, height } = ctx.canvas;
        const rows = Math.min(height, (512 - y) / step);
        let sky = lateSky.get(tile);
        if (sky) lateSky.delete(tile);
        else {
          // Do not hold up terrain on a slow art connection. Let OSD show
          // the capture, then update just this tile once its sky arrives.
          const pending = skyAt(step).then(paint => paint({ x, y, step, width, height: rows }));
          let timeout: number | undefined;
          const deadline = new Promise<undefined>(done => { timeout = window.setTimeout(done, 80); });
          const result = await Promise.race([pending, deadline]).finally(() => window.clearTimeout(timeout));
          if (result === undefined) {
            event.resetData();
            const { viewer } = event.tiledImage;
            void pending.then(pixels => {
              if (!pixels || viewer.isDestroyed() || !tile.loaded || tile.tiledImage !== event.tiledImage) return;
              lateSky.set(tile, pixels);
              return viewer.world.requestTileInvalidateEvent([tile], Date.now(), true);
            }).catch(() => {});
            return;
          }
          if (!result) return;
          sky = result;
        }
        if (await event.outdated()) return;
        const pixels = ctx.getImageData(0, 0, width, rows);
        if (fillReferenceSky(pixels.data, sky)) {
          ctx.putImageData(pixels, 0, 0);
          await event.setData(ctx, 'context2d');
        }
      } catch {
        // A restricted canvas or missing artwork must never block a guess.
        event.resetData();
      }
    },
  };
}
