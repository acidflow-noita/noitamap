import { sharedCpuTerrainPool } from './cpu-terrain-client';
import { selectedSky } from '../sky/layer';
import { ngPlusSurfaceLayout } from './ng-plus-surface-layout';

declare const OpenSeadragon: any;

const TILE_SIZE = 128;
let nextSource = 0;

/** A sparse OSD pyramid over the replacement surface. Opening an underground
 * view creates no surface jobs. Coordinates remain absolute across all PWs. */
export function addNGPlusSurface(viewer: any, seed: number, pixels: Uint32Array, cells: Uint16Array,
  worldSize: number, worlds: number[], isCurrent: () => boolean, onAdd: (item: any) => void) {
  const layout = ngPlusSurfaceLayout(cells, worldSize, worlds);
  if (!layout || !isCurrent()) return;
  const { x: originX, y: originY, width, height } = layout;
  const maxLevel = Math.ceil(Math.log2(Math.max(width, height)));
  const source = new OpenSeadragon.TileSource({ width, height, tileSize: TILE_SIZE, tileOverlap: 0, minLevel: 0, maxLevel });
  const pool = sharedCpuTerrainPool();
  let sky = selectedSky(viewer);
  const createContext = () => pool.context({ kind: 'ng-plus-surface', seed, pixels, cells, sky });
  let generation = createContext();
  let surface: { getDrawArea(): unknown; getFullyLoaded(): boolean; requestInvalidate(restore: boolean): Promise<void> } | undefined;
  let failure: Error | undefined;
  let serial = ++nextSource;
  const downloaded = new WeakMap<object, number>();
  function bounds(level: number, column: number, row: number) {
    const step = 2 ** (maxLevel - level);
    return { x: originX + column * TILE_SIZE * step, y: originY + row * TILE_SIZE * step, step,
      width: Math.min(TILE_SIZE, Math.ceil(width / step) - column * TILE_SIZE),
      height: Math.min(TILE_SIZE, Math.ceil(height / step) - row * TILE_SIZE) };
  }
  const validTile = source.tileExists.bind(source);
  source.tileExists = (level: number, x: number, y: number) => {
    if (generation.released || !validTile(level, x, y)) return false;
    const tile = bounds(level, x, y);
    return layout.intersects(tile.x, tile.y, tile.width * tile.step, tile.height * tile.step);
  };
  source.getTileUrl = (level: number, x: number, y: number) => `ng-plus-surface://${serial}/${level}/${x}/${y}`;
  source.hasTransparency = () => true;
  async function render({ level, x, y }: { level: number; x: number; y: number }, signal: AbortSignal) {
    const tile = bounds(level, x, y);
    while (isCurrent() && source.tileExists(level, x, y)) {
      signal.throwIfAborted();
      const current = generation;
      const data = await pool.render(current, tile, signal, () => {
        if (!isCurrent()) throw new DOMException('NG+ surface changed', 'AbortError');
        return level - maxLevel;
      }).catch(error => {
        // A weather change can release the worker during a normal tile load.
        if (current === generation) throw error;
      });
      if (current !== generation) continue;
      signal.throwIfAborted();
      if (!isCurrent() || current.released) break;
      const canvas = document.createElement('canvas');
      canvas.width = tile.width; canvas.height = tile.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Cannot draw NG+ surface tile');
      ctx.putImageData(new ImageData(new Uint8ClampedArray(data.pixels), tile.width, tile.height), 0, 0);
      return { ctx, serial };
    }
    throw new Error('Obsolete NG+ surface tile');
  }
  source.downloadTileStart = async (job: any) => {
    const controller = new AbortController();
    job.userData = { ...job.userData, surfaceAbort: controller };
    try {
      const result = await render(job.tile, controller.signal);
      if (controller.signal.aborted) return;
      downloaded.set(job.tile, result.serial);
      job.finish(result.ctx, null, 'context2d');
    } catch (error) {
      if (!controller.signal.aborted) {
        if (isCurrent() && !generation.released) failure = new Error('NG+ surface tile failed', { cause: error });
        job.fail(String(error));
      }
    }
  };
  source.downloadTileAbort = (job: any) => job.userData?.surfaceAbort?.abort();
  // Replacement hills paint opaque sky where the capture used to show ground.
  // Keep existing tiles visible until OSD can swap in each repainted tile.
  function repaint(event: any) {
    if (event.tiledImage !== surface || downloaded.get(event.tile) === serial || !isCurrent()) return;
    return render(event.tile, new AbortController().signal).then(async result => {
      if (result.serial === serial && isCurrent() && !generation.released && !await event.outdated())
        await event.setData(result.ctx, 'context2d');
    }).catch(error => {
      if (isCurrent() && !generation.released) console.warn('[Sky] NG+ surface refresh failed', error);
    });
  }
  function refreshSky() {
    const next = selectedSky(viewer);
    if (!isCurrent() || generation.released || next === sky || next?.seed !== seed ||
        (sky && next.ngPlus !== sky.ngPlus)) return;
    sky = next;
    const previous = generation;
    generation = createContext();
    pool.release(previous, undefined, true);
    serial = ++nextSource;
    void surface?.requestInvalidate(false);
  }
  viewer.addHandler?.('seeded-sky-presented', refreshSky);
  viewer.addHandler?.('tile-invalidated', repaint);
  const destroy = source.destroy.bind(source);
  source.destroy = (...args: any[]) => {
    viewer.removeHandler?.('seeded-sky-presented', refreshSky);
    viewer.removeHandler?.('tile-invalidated', repaint);
    if (generation.released) return;
    pool.release(generation);
    destroy(...args);
  };
  try {
    viewer.addTiledImage({ tileSource: source, x: originX, y: originY, width,
      success: ({ item }: any) => {
        if (isCurrent()) { surface = item; onAdd(item); }
        else viewer.world.removeItem(item);
      }, error: () => {
        failure = new Error('Could not open NG+ surface');
        source.destroy();
      } });
  } catch (error) { source.destroy(); throw error; }
  // Check at publication, after scenes have loaded in parallel. OSD leaves
  // fullyLoaded unchanged when a pan takes the layer out of view, so waiting
  // only for its fully-loaded-change event could strand an underground view.
  return async function waitForVisibleSurface() {
    while (isCurrent()) {
      if (surface && (!surface.getDrawArea() || surface.getFullyLoaded())) return;
      if (failure) throw failure;
      if (generation.released) return;
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    }
  };
}
