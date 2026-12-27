import left from './overview/left.webp?inline';
import middle from './overview/middle.webp?inline';
import right from './overview/right.webp?inline';
import { regularPublication } from './publication';

declare const OpenSeadragon: any;

// Byte-identical copies of each publication's 9/0_0.webp. One tile covers
// its whole world, including the overlap at the left and middle joins.
const level = 9;
const images = new Map([
  ['regular-bg-v1-1797317045', { url: left, width: 142, world: 0 }],
  ['regular-bg-v1-1797316979', { url: middle, width: 142, world: 1 }],
  ['regular-bg-v1-1797317053', { url: right, width: 140, world: 2 }],
]);
type Group = { members: { tile: any; current: () => boolean }[]; waiting: boolean; timeout?: ReturnType<typeof setTimeout> };
type Frame = { version: string; group: Group; ready: Promise<HTMLImageElement> };
const frames = new WeakMap<object, Frame>();
const openings = new WeakMap<object, Group>();
const bases = new WeakMap<object, any>();
const previews = new WeakMap<object, { version: string; query: string }>();

/** A provisional query may become the confirmed version of the same
 * capture. A different publication must get its own loading artwork. */
export function templeOverviewWorld(source: any) {
  const entry = previews.get(source);
  if (entry && (source.queryParams === entry.query || source.queryParams === '?v=' + entry.version))
    return images.get(entry.version)?.world;
}

async function decode(url: string, width: number) {
  const image = new Image();
  // These tiny WebPs are part of the viewer bundle. Draw them as soon
  // as they are available, even if the async decode queue is busy with
  // hundreds of high-resolution tiles on reload.
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error('Overview unavailable'));
    image.src = url;
  });
  if (image.naturalWidth !== width || image.naturalHeight !== 288)
    throw new Error('Unexpected overview dimensions');
  return image;
}

/** Decode locally while the viewer opens. Detail, input and the seed
 * pipeline never wait on the overview and it needs no image-loader slot. */
export function prepareRegularOverviews(sources: { tileSource: any }[]) {
  if (sources.length !== 3 || typeof Image === 'undefined') return;
  const jobs = [];
  for (const { tileSource: source } of sources) {
    const entry = regularPublication(source.tilesUrl);
    const image = entry && images.get(entry.version);
    if (!entry || !image || source.maxLevel !== 17 || source.getClosestLevel?.() !== level ||
        source.height !== 73728 || source.width !== image.width * 256) return;
    jobs.push({ source, image, version: entry.version });
  }
  const group: Group = { members: [], waiting: true };
  for (const { source, image, version } of jobs) {
    const ready = decode(image.url, image.width);
    void ready.catch(() => {}); // A map change can discard the source before installation.
    frames.set(source, { version, ready, group });
  }
}

/** Use the same OSD cache, position, clipping and redraw path as a downloaded
 * tile. Never insert a tile into a different publication or a reset image. */
export function seedRegularOverview(item: any, version?: string) {
  const source = item.source, frame = frames.get(source);
  previews.delete(source);
  if (!frame) return false;
  frames.delete(source);
  const { group } = frame;
  if (frame.version !== version || typeof item._setTileLoaded !== 'function' || !item.viewer) {
    group.waiting = false;
    return false;
  }
  previews.set(source, { version: frame.version, query: source.queryParams });
  const tile = item._getTile(0, 0, level, OpenSeadragon.now(), source.getNumTiles(level));
  if (!tile.exists || tile.loaded || tile.loading || item._tryFindTileCacheRecord(tile)) {
    group.waiting = false;
    return false;
  }
  tile.loading = true;
  const current = () => item.viewer?.world?.getIndexOfItem(item) >= 0 && item.tilesMatrix?.[level]?.[0]?.[0] === tile;
  group.members.push({ tile, current });
  if (!group.timeout) {
    const viewer = item.viewer;
    openings.set(viewer, group);
    // Also bound the wait if a source is discarded before add-item or a
    // drawer never finishes processing an otherwise decoded tile.
    group.timeout = setTimeout(() => {
      if (openings.get(viewer) !== group) return;
      openings.delete(viewer);
      if (viewer.world) viewer.forceRedraw();
    }, 1000);
  }
  bases.set(item, tile);
  const retry = () => {
    group.waiting = false;
    clearTimeout(timer);
    if (!current() || tile.loaded) return;
    bases.delete(item);
    tile.loading = false;
    item._loadTile(tile, OpenSeadragon.now());
  };
  // A browser can suspend an image decode indefinitely. Resume the
  // ordinary loader if the local WebP is unavailable.
  const timer = setTimeout(retry, 1000);
  void frame.ready.then(image => {
    clearTimeout(timer);
    if (!current()) { group.waiting = false; return; }
    if (bases.get(item) !== tile) return;
    // These are the only copies behind the fine tiles. A GPU reset can
    // clear both the display and ordinary accelerated tile canvases while
    // OSD still considers them loaded. Keep the small sources CPU-backed.
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas unavailable');
    canvas.addEventListener('contextrestored', () => {
      if (!current()) return;
      ctx.drawImage(image, 0, 0);
      item.viewer.forceRedraw();
    });
    ctx.drawImage(image, 0, 0);
    item._setTileLoaded(tile, ctx, null, 'context2d');
  }).catch(retry);
  return true;
}

/** Hold the sky and overlays with the background. The three local image
 * callbacks can land on different frames, especially on a cold start. */
export function waitingForRegularOverview(viewer: object) {
  const group = openings.get(viewer);
  if (!group) return false;
  const members = group.members;
  if (group.waiting && members.every(m => m.current()) &&
      (members.length < 3 || members.some(({ tile }) => !tile.loaded || tile.processing))) return true;
  clearTimeout(group.timeout);
  openings.delete(viewer);
  return false;
}

export function regularBase(item: any) {
  const tile = bases.get(item);
  if (tile && item.tilesMatrix?.[level]?.[0]?.[0] === tile) return tile;
  if (tile) bases.delete(item);
}
