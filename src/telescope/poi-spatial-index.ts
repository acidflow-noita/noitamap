/**
 * poi-spatial-index.ts
 *
 * Builds a Flatbush spatial index over all POIs from a GenerationResult,
 * and loads the static spritesheet + atlas for rendering markers.
 */

import Flatbush from "flatbush";
import { unpackMarkerAtlas, decodePackedSheet, rememberMarkerSheet, type MarkerSheet } from './marker-sheet';
import { startOverview } from './marker-art';
import type { Overview } from './marker-overview';
import { markerBuffers, markerTransfer } from './marker-transfer';
import { PAGE_ITEMS, type SharedPOIPages } from './generation-page';
import { takeMarkerWorker, releaseMarkerWorker, mayRetainMarkerWorker } from './marker-worker-client';
import { createGenerationCheckpoint, yieldMapTask } from './generation-task';
import type { GenerationResult } from "./telescope-adapter";
import { applySpoilerFree, isSpoilerFree } from "../spoiler-free";
import { isSkipCreatures } from "../skip-creatures";
import { immutableTelescopeAssets, revisionedAssetUrl } from './immutable-assets';
import { url as markerAtlasUrl, revision as markerAtlasRevision, sheetUrl, fallbackSheetUrl, sheetRevision } from 'virtual:noitamap-marker-atlas';

import { primeWorldPart, readWorldPart } from './prepared-world-cache';
import { restoreMarkers, type MarkerTable, type PackedMarkers } from './marker-records';
import { prepareSpellFloor, settleCard, spellInput, spellRooms } from './spell-input';
import { trapInput, trapRooms } from './trap-input';
import { trapCoverageInput } from './trap-coverage-input';
import { lukkiInput } from './lukki-input';
import { loadPlacementPixels, lukkiScenes } from './lukki-scenes';
import { worldKernel } from './world-kernel';
import { collectPortals, preparePortalPlacements } from '../portals/placements';
import { FIRST_FRAME_SIZE, fixedMarkers, prepareMarkerBounds, projectMarkerGroup, type AtlasEntry, type MarkerItem } from './marker-projection';

export { FIRST_FRAME_SIZE, getSpriteKey, perkAtlasKey, resolveSpellKey, type AtlasEntry, type MarkerItem } from './marker-projection';
export { CONTAINER_TYPES, CHEST_ONLY_TYPES } from './poi-containers';

export interface MarkerIndex {
  index: Flatbush;
  atlas: Record<string, AtlasEntry>;
  items: MarkerItem[];
  table?: MarkerTable;
  /** Bounding box origin in OSD viewport coordinates. */
  originX: number;
  originY: number;
  /** Bounding box dimensions in OSD viewport coordinates. */
  bboxWidth: number;
  bboxHeight: number;
}

export interface MarkerData extends MarkerIndex {
  spritesheet: MarkerSheet;
}

// ─── Spritesheet + Atlas cache ──────────────────────────────────────────────

let cachedSpritesheet: MarkerSheet | null = null;
let cachedAtlas: Record<string, AtlasEntry> | null = null;
let spritesheetLoading: Promise<MarkerSheet> | null = null;
let atlasLoading: Promise<Record<string, AtlasEntry>> | null = null;

async function loadSpritesheet(): Promise<MarkerSheet> {
  if (cachedSpritesheet) return cachedSpritesheet;
  return spritesheetLoading ??= (async () => {
    const source = sheetUrl;
    let local: string | undefined, png: Blob | undefined;
    try {
      const blob = await immutableTelescopeAssets.fetchBlob('marker-spritesheet', sheetRevision,
        signal => fetch(source, { cache: 'force-cache', signal }));
      if (fallbackSheetUrl) {
        cachedSpritesheet = await decodePackedSheet(blob);
        return cachedSpritesheet;
      }
      png = blob;
      local = URL.createObjectURL(png);
    } catch { /* A blocked fetch or unsupported bitmap decoder can still use the PNG. */ }
    const image = (url: string) => new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      // Firefox can fire load with the entire sheet still compressed. A
      // synchronous first draw then blocks the visible map on PNG decoding.
      img.decoding = 'async';
      img.onload = async () => {
        try { await img.decode?.(); } catch { /* A loaded image may still be drawable. */ }
        resolve(img);
      };
      img.onerror = reject;
      img.src = url;
    });
    try {
      if (local && png) {
        try {
          cachedSpritesheet = await image(local);
          rememberMarkerSheet(cachedSpritesheet, png);
        } catch { cachedSpritesheet = await image(source); }
      } else cachedSpritesheet = await image(fallbackSheetUrl ?? source);
      return cachedSpritesheet;
    } finally {
      if (local) URL.revokeObjectURL(local);
    }
  })().finally(() => { spritesheetLoading = null; });
}

export async function loadMarkerAtlas(): Promise<Record<string, AtlasEntry>> {
  if (cachedAtlas) return cachedAtlas;
  return atlasLoading ??= immutableTelescopeAssets.fetchBytes('marker-atlas', markerAtlasRevision,
    signal => fetch(revisionedAssetUrl(markerAtlasUrl, markerAtlasRevision), { cache: 'force-cache', signal }))
  .then(bytes => unpackMarkerAtlas(JSON.parse(new TextDecoder().decode(bytes))))
  .catch(async () => (await import("../data/atlas.json")).default)
  .then(atlas => {
    cachedAtlas = atlas;
    return cachedAtlas!;
  }).finally(() => { atlasLoading = null; });
}

export function canPrepareMarkersInWorker(result: GenerationResult): boolean {
  return typeof Worker !== 'undefined' && Object.values(result.poisByPW).some(pois => pois.length >= 512);
}

// Bump the format when world-to-marker projection or record layout changes.
// Group sizes and the marker sheet can stay identical after a footprint
// changes or a duplicate wand becomes a non-rendered link alias.
const markerPart = (sizes: PackedMarkers['groups'], skipCreatures: boolean) =>
  ['marker-records-v12', markerAtlasRevision, Number(skipCreatures), JSON.stringify(sizes)].join('/');

export function primeMarkerRecords(world: string, sizes: PackedMarkers['groups'], signal: AbortSignal) {
  return primeWorldPart(world, markerPart(sizes, isSkipCreatures()), signal);
}

type MarkerCache = boolean | 'new' | SharedPOIPages;

type Feed = {
  pages: SharedPOIPages;
  part: string;
  ready: boolean;
  send?: (world: string, offset: number) => void;
  abort: () => void;
  projection?: Promise<Awaited<ReturnType<typeof restoreMarkers>>>;
};
const markerFeeds = new WeakMap<GenerationResult, Feed>();

/** Run one ordered marker stream while the same scan packets are being
 * assembled into the public inventory. A failed or abandoned scan never
 * lends its worker to another generation, even with an identical seed. */
export function connectMarkerScans(seed: number, center: number, worlds: number[], signal: AbortSignal) {
  const atlas = cachedAtlas;
  if (!atlas || signal.aborted || typeof MessageChannel !== 'function') return;
  const skip = isSkipCreatures();
  let slot: ReturnType<typeof takeMarkerWorker> | undefined;
  const expiry = setTimeout(cancel, 15000);
  function release() {
    clearTimeout(expiry);
    signal.removeEventListener('abort', cancel);
    const current = slot;
    slot = undefined;
    return current;
  }
  function cancel() { release()?.worker.terminate(); }
  try {
    slot = takeMarkerWorker();
    void loadPlacementPixels().catch(() => {}); // Placement retries a failed preload.
    const links = worlds.map(() => new MessageChannel());
    const inputs = links.map(pair => pair.port1);
    signal.addEventListener('abort', cancel, { once: true });
    slot.worker.onmessage = slot.worker.onmessageerror = slot.worker.onerror = cancel;
    slot.worker.postMessage({ type: 'inputs', inputs, worlds, seed, center, skip,
      atlas: slot.atlas === atlas ? undefined : atlas }, inputs);
    slot.atlas = atlas;
    type Layout = Pick<GenerationResult, 'seed' | 'worldSize' | 'tileLayers' | 'biomeData'>;
    let sent: Layout | undefined;
    return { ports: links.map(pair => pair.port2), cancel,
      // Regular generation owns immutable Wang layers. Let the marker
      // worker prepare the trap masks as soon as the ordered scans finish.
      terrain(layout: Layout) {
        if (!slot || sent || skip || layout.seed !== seed || signal.aborted) return;
        try {
          const grid = trapCoverageInput(layout);
          if (!grid) return;
          slot.worker.postMessage({ type: 'terrain', seed, grid });
          sent = { seed: layout.seed, worldSize: layout.worldSize, tileLayers: layout.tileLayers, biomeData: layout.biomeData };
        } catch { /* A normal start can still send the grid. */ }
      },
      matches(result: GenerationResult) {
        return !!sent && sent.seed === result.seed && sent.worldSize === result.worldSize &&
          sent.tileLayers === result.tileLayers && sent.biomeData === result.biomeData;
      },
      claim() {
      if (skip !== isSkipCreatures() || atlas !== cachedAtlas) return;
      return release();
    }};
  } catch { cancel(); return; }
}

/** A fresh desktop switch already visits every marker to stamp its stable ID.
 * Ship each complete page at that point, while the remaining IDs and search
 * rows are still being prepared. The ordinary draw owns the only adoption. */
export function startMarkerFeed(result: GenerationResult, signal: AbortSignal, pages: SharedPOIPages,
  viewer?: unknown, scans?: ReturnType<typeof connectMarkerScans>) {
  if (!cachedAtlas || signal.aborted || !canPrepareMarkersInWorker(result)) return;
  const atlas = cachedAtlas;
  const groups = Object.entries(result.poisByPW);
  const sizes = groups.map(([world, pois]): [string, number] => [world, pois.length]);
  const skipCreatures = isSkipCreatures(), part = markerPart(sizes, skipCreatures);
  const controller = new AbortController();
  const abort = () => {
    controller.abort();
    feed.send = undefined;
    if (markerFeeds.get(result) === feed) markerFeeds.delete(result);
  };
  markerFeeds.get(result)?.abort();
  const feed: Feed = { pages, part, ready: false, abort };
  markerFeeds.set(result, feed);
  signal.addEventListener('abort', abort, { once: true });
  feed.projection = project();
  void feed.projection.catch(abort); // Cancellation can precede the draw.
  return (world: string, offset: number) => feed.send?.(world, offset);

  async function project() {
    let leased: Worker | undefined;
    let painting: ReturnType<typeof startOverview>;
    try {
      const direct = scans?.claim();
      const slot = direct ?? takeMarkerWorker();
      const worker = leased = slot.worker;
      const sheet = cachedSpritesheet ?? spritesheetLoading;
      if (viewer && sheet && !isSpoilerFree()) {
        try { painting = startOverview(viewer, sheet, signal); } catch { /* Optional overview. */ }
      }
      const lukki = lukkiInput(result, skipCreatures);
      const traps = trapInput(result, skipCreatures), spells = spellInput(result);
      const spiders = lukkiScenes(result, lukki), mounts = trapRooms(result, traps);
      const cards = spellRooms(result, spells);
      const useTerrain = direct && traps?.grid && scans?.matches(result);
      const rooms = spiders || mounts || cards ? Promise.all([spiders, mounts, cards]) : undefined;
      void rooms?.catch(abort);
      worker.postMessage({ type: 'start', atlas: slot.atlas === atlas ? undefined : atlas, seed: result.seed,
        worldCenter: result.worldCenter, worldSize: result.worldSize, worldCacheKey: result.worldCacheKey,
        part, persistent: mayRetainMarkerWorker(), skipCreatures, groups: sizes, streaming: true,
        lukki, ...(useTerrain ? { useTerrain: true } : { traps }), spells, overview: painting?.hint }, painting ? [painting.hint.port] : []);
      const finished = new Promise<{ packed: PackedMarkers; overview?: Overview }>((resolve, reject) => {
        controller.signal.onabort = () => reject(controller.signal.reason);
        worker.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data);
        worker.onerror = worker.onmessageerror = () => reject(new Error('Marker worker unavailable'));
      });
      let group = 0, next = 0;
      const entrances: { item: string; x: number; y: number }[] = [];
      feed.send = (world, offset) => {
        try {
          while (sizes[group]?.[1] === 0) ++group;
          if (world !== sizes[group]?.[0] || offset !== next) return abort();
          const length = Math.min(PAGE_ITEMS, sizes[group][1] - offset);
          const page = pages(world, offset);
          // Packed rows are only canonical creature groups and scenery.
          // Every possible Buried Eye entrance is in the remaining records.
          for (const row of (Array.isArray(page) ? page : page.other) as typeof entrances) {
            if (row.item === 'buried_eye_teleporter') entrances.push(row);
          }
          if (!direct) {
            const batch = Array.isArray(page) ? page : { page, length };
            // Keep these buffers live for the snapshot writer.
            worker.postMessage({ type: 'group', pw: parseInt(world), group, offset, batch });
          }
          next += length;
          if (next === sizes[group][1]) { group++; next = 0; }
          while (sizes[group]?.[1] === 0) ++group;
          if (group === sizes.length) {
            feed.send = undefined;
            const portals = preparePortalPlacements(result, entrances);
            if (rooms) void rooms.then(([scenes, trapScenes, spellScenes]) => {
              if (!controller.signal.aborted) worker.postMessage({ type: 'finish', portals, scenes, trapScenes, spellScenes });
            }).catch(abort);
            else worker.postMessage({ type: 'finish', portals });
            feed.ready = true;
          }
        } catch { abort(); }
      };
      const { packed, overview } = await finished;
      controller.signal.throwIfAborted();
      if (!feed.ready) throw new Error('Incomplete marker feed');
      slot.atlas = atlas;
      releaseMarkerWorker(slot);
      leased = undefined;
      const projection = await restoreMarkers(packed, groups, createGenerationCheckpoint(controller.signal, yieldMapTask));
      painting?.attach(projection.table, overview);
      painting = undefined;
      return projection;
    } finally {
      painting?.cancel();
      feed.send = undefined;
      signal.removeEventListener('abort', abort);
      controller.signal.onabort = null;
      leased?.terminate();
    }
  }
}

/** Keep worker messages bounded: Firefox serializes a postMessage argument on its caller. */
async function prepareMarkerItems(result: GenerationResult, atlas: Record<string, AtlasEntry>, signal?: AbortSignal, cacheWorld: MarkerCache = false) {
  const groups = Object.entries(result.poisByPW);
  const skipCreatures = isSkipCreatures();
  const { worldSize, worldCenter } = result;
  const worldCacheKey = result.poiCacheKey ?? result.worldCacheKey;
  const groupSizes = groups.map(([key, pois]): [string, number] => [key, pois.length]);
  const part = markerPart(groupSizes, skipCreatures);
  const feed = markerFeeds.get(result);
  if (feed && typeof cacheWorld === 'function') {
    markerFeeds.delete(result);
    if (feed.ready && feed.part === part && feed.pages === cacheWorld && feed.projection) {
      signal?.addEventListener('abort', feed.abort, { once: true });
      try { return await feed.projection; }
      catch { signal?.throwIfAborted(); } // Retry a failed feed through the ordinary path.
      finally { signal?.removeEventListener('abort', feed.abort); }
    } else feed.abort();
  }
  if (cacheWorld === true && worldCacheKey) {
    const cached = await readWorldPart<PackedMarkers>(worldCacheKey, part);
    signal?.throwIfAborted();
    if (cached) {
      // Time only the validation work. A long IndexedDB read already
      // gave the browser a task boundary and must not consume the CPU slice.
      try { return await restoreMarkers(cached, groups, createGenerationCheckpoint(signal)); }
      catch (error) { signal?.throwIfAborted(); console.warn('[POISpatialIndex] Invalid stored markers', error); }
    }
  }
  // The disk lookup and the worker each yield independently. Start the
  // eight-millisecond input budget when the main thread has work to do.
  const yieldTask = result.poiCacheKey ? undefined : yieldMapTask;
  const checkpoint = createGenerationCheckpoint(signal, yieldTask);
  const portals = collectPortals(result);
  const lukki = lukkiInput(result, skipCreatures);
  const traps = trapInput(result, skipCreatures), spells = spellInput(result);
  const rooms = Promise.all([lukkiScenes(result, lukki), trapRooms(result, traps), spellRooms(result, spells)]);
  void rooms.catch(() => {}); // Joined below after sending the marker batches.
  const items: MarkerItem[] = [];
  if (canPrepareMarkersInWorker(result)) {
    let worker: Worker | undefined;
    let abort: (() => void) | undefined;
    try {
      const slot = takeMarkerWorker();
      worker = slot.worker;
      const active = worker;
      const finished = new Promise<PackedMarkers>((resolve, reject) => {
        abort = () => reject(signal!.reason);
        signal?.addEventListener('abort', abort, { once: true });
        active.onmessage = ({ data }) => data.error ? reject(new Error(data.error)) : resolve(data.packed);
        active.onerror = active.onmessageerror = () => reject(new Error('Marker worker unavailable'));
      });
      // Sending later batches yields to input. Observe a failure even if it arrives during that yield.
      void finished.catch(() => {});
      active.postMessage({ type: 'start', atlas: slot.atlas === atlas ? undefined : atlas, seed: result.seed, worldCenter, worldSize, worldCacheKey,
        part: cacheWorld ? part : undefined, persistent: mayRetainMarkerWorker(), skipCreatures, groups: groupSizes,
        lukki, traps, spells });
      // Published inventories can use full ID-stamped pages, just like
      // the live page feed. Short final pages retain their original offsets.
      const batchSize = result.poiCacheKey ? PAGE_ITEMS : 256;
      for (const [group, [key, pois]] of groups.entries()) {
        const pw = parseInt(key);
        for (let offset = 0; offset < pois.length;) {
          const pause = checkpoint(); if (pause) await pause;
          if (typeof cacheWorld === 'function' && offset % PAGE_ITEMS === 0) {
            const page = cacheWorld(key, offset);
            if (!Array.isArray(page)) {
              // Keep the backing buffers intact for the concurrent cache write.
              const batch = { page, length: Math.min(PAGE_ITEMS, pois.length - offset) };
              active.postMessage({ type: 'group', pw, group, offset, batch });
              offset += PAGE_ITEMS;
              continue;
            }
          }
          const batch = markerTransfer(pois.slice(offset, offset + batchSize), key, offset);
          active.postMessage({ type: 'group', pw, group, offset, batch }, markerBuffers(batch));
          offset += batchSize;
        }
      }
      const [scenes, trapScenes, spellScenes] = await rooms;
      signal?.throwIfAborted();
      active.postMessage({ type: 'finish', portals, scenes, trapScenes, spellScenes });
      const packed = await finished;
      slot.atlas = atlas;
      releaseMarkerWorker(slot);
      worker = undefined;
      return await restoreMarkers(packed, groups, createGenerationCheckpoint(signal, yieldTask));
    } catch (error) {
      signal?.throwIfAborted();
      console.warn('[POISpatialIndex] Falling back to local marker preparation', error);
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
      worker?.terminate();
    }
  }
  for (const [key, pois] of groups) {
    const group = await projectMarkerGroup(pois, parseInt(key), worldCenter, atlas, skipCreatures, checkpoint);
    for (const item of group) items.push(item);
  }
  if (spells) {
    const [prepare, [, , masks]] = await Promise.all([prepareSpellFloor(spells), rooms]);
    const floor = prepare(masks);
    for (const item of items) {
      if (item.poi.spellSpawnY === undefined) continue;
      const pause = checkpoint(); if (pause) await pause;
      settleCard(item, floor);
    }
  }
  items.push(...fixedMarkers(result, portals, items));
  // The worker owns placement. Load its solver on the main thread only
  // for the local fallback, keeping the terrain code out of menu startup.
  if (lukki) {
    const [{ placeLukki }, [scenes]] = await Promise.all([import('./lukki-poses'), rooms]);
    signal?.throwIfAborted();
    lukki.scenes = scenes;
    placeLukki(lukki, atlas, items, worldKernel());
  }
  if (traps) {
    const [{ placeTrapMounts }, [, trapScenes]] = await Promise.all([import('./trap-mounts'), rooms]);
    signal?.throwIfAborted();
    await placeTrapMounts(traps, trapScenes, atlas, items);
  }
  return { items, table: undefined, bounds: await prepareMarkerBounds(items, atlas, worldCacheKey, checkpoint) };
}

export async function buildMarkerData(result: GenerationResult, signal?: AbortSignal, cacheWorld: MarkerCache = false): Promise<MarkerData> {
  const [index, spritesheet] = await Promise.all([buildMarkerIndex(result, signal, cacheWorld), loadSpritesheet()]);
  signal?.throwIfAborted();
  return Object.assign(index, { spritesheet });
}

/** Baked markers still need their hit targets but do not need a second copy
 * of the sheet that painted them. */
export async function buildMarkerIndex(result: GenerationResult, signal?: AbortSignal, cacheWorld: MarkerCache = false): Promise<MarkerIndex> {
  const atlas = await loadMarkerAtlas();
  signal?.throwIfAborted();
  const projection = await prepareMarkerItems(result, atlas, signal, cacheWorld);
  signal?.throwIfAborted();
  const { table, bounds } = projection;
  const count = table?.count ?? projection.items.length;
  const { data, originX, originY, bboxWidth, bboxHeight } = bounds;
  const index = Flatbush.from(data);

  console.log(
    `[POISpatialIndex] Built index with ${count} markers, bbox: (${Math.round(originX)},${Math.round(originY)}) ${Math.round(bboxWidth)}x${Math.round(bboxHeight)}`,
  );
  return { index, atlas, table, get items() { return projection.items; },
    originX, originY, bboxWidth, bboxHeight };
}

/**
 * Native (unscaled) pixel size of a sprite in the atlas, so callers can display
 * it at an integer multiple (×2, ×3) for crisp nearest-neighbour scaling.
 * Returns null if the atlas isn't loaded or the key is missing.
 */
export function getSpriteNativeSize(keyRaw: string | string[]): { w: number; h: number } | null {
  if (!cachedAtlas) return null;
  const key = Array.isArray(keyRaw) ? keyRaw[0] : keyRaw;
  const resolved = applySpoilerFree(key, cachedAtlas);
  const e = cachedAtlas[resolved] || cachedAtlas[key];
  if (!e) return null;
  const frame = FIRST_FRAME_SIZE[resolved] || FIRST_FRAME_SIZE[key];
  return { w: frame ? frame.w : e.w, h: frame ? frame.h : e.h };
}

/**
 * Draw a sprite (or array of sprite layers) from the atlas directly onto a canvas element.
 * Preserve the native canvas size while a baked card first opens its sheet.
 * Returns the canvas, or null if all sprite keys are missing.
 */
export function drawSpriteToCanvas(
  keyRaw: string | string[],
  displayW: number,
  displayH: number,
): HTMLCanvasElement | null {
  if (!cachedAtlas) return null;
  const keys = Array.isArray(keyRaw) ? keyRaw : [keyRaw];
  let canvas: HTMLCanvasElement | null = null;
  let ctx: CanvasRenderingContext2D | null = null;
  let rootScale = 1;
  let rootCenterX = displayW / 2;
  let rootCenterY = displayH / 2;

  const posed = keys.length > 1 && cachedAtlas[keys[0]]?.lukki;
  const scrubbed = applySpoilerFree(keys[0], cachedAtlas) !== keys[0];
  for (const key of posed ? (scrubbed ? [keys[0]] : keys.slice(1)) : keys) {
    const resolvedKey = applySpoilerFree(key, cachedAtlas);
    const entry = cachedAtlas[resolvedKey];
    if (!entry) continue;

    if (!canvas || !ctx) {
      canvas = document.createElement("canvas");
      canvas.width = displayW;
      canvas.height = displayH;
      canvas.style.imageRendering = "pixelated";
      ctx = canvas.getContext("2d")!;
      ctx.imageSmoothingEnabled = false;

      // Determine root dimensions to anchor the piece origins
      const rootResolved = applySpoilerFree(keys[0], cachedAtlas);
      const rootEntry = cachedAtlas[rootResolved] || entry; // fallback to current if 0 is missing
      const rootFrame = FIRST_FRAME_SIZE[keys[0]];
      const rootW = rootFrame ? rootFrame.w : rootEntry.w;
      const rootH = rootFrame ? rootFrame.h : rootEntry.h;
      rootScale = Math.min(displayW / rootW, displayH / rootH, 1);

      const r_ox = rootEntry.ox ?? rootW / 2;
      const r_oy = rootEntry.oy ?? rootH / 2;
      // We want root's origin to be perfectly centered, adjusted for its size taking up space
      const rootDrawW = rootW * rootScale;
      const rootDrawH = rootH * rootScale;
      rootCenterX = (displayW - rootDrawW) / 2 + r_ox * rootScale;
      rootCenterY = (displayH - rootDrawH) / 2 + r_oy * rootScale;
    }

    const frame = FIRST_FRAME_SIZE[key];
    const srcW = frame ? frame.w : entry.w;
    const srcH = frame ? frame.h : entry.h;
    const l_ox = entry.ox ?? srcW / 2;
    const l_oy = entry.oy ?? srcH / 2;

    const drawW = srcW * rootScale;
    const drawH = srcH * rootScale;
    const drawX = rootCenterX - l_ox * rootScale;
    const drawY = rootCenterY - l_oy * rootScale;

    const paint = (sheet: MarkerSheet) => ctx!.drawImage(sheet, entry.x, entry.y, srcW, srcH, drawX, drawY, drawW, drawH);
    if (cachedSpritesheet) paint(cachedSpritesheet);
    else void loadSpritesheet().then(paint).catch(() => {});
  }

  return canvas;
}

/**
 * Get the sprite's hotspot offset as pixel values relative to the displayed size.
 * Returns { dx, dy } — CSS translate values to shift the sprite so the hotspot
 * aligns with the entity position. If no offset data, returns center offset.
 */
export function getSpriteOffset(
  keyRaw: string | string[],
  displayW: number,
  displayH: number,
): { dx: number; dy: number } {
  if (!cachedAtlas) return { dx: -displayW / 2, dy: -displayH / 2 };
  const key = Array.isArray(keyRaw) ? keyRaw[0] : keyRaw; // use root body component for offsets
  const resolvedKey = applySpoilerFree(key, cachedAtlas);
  const entry = cachedAtlas[resolvedKey];
  if (!entry) return { dx: -displayW / 2, dy: -displayH / 2 };
  const srcW = entry.w || 1;
  const srcH = entry.h || 1;
  const ox = entry.ox ?? srcW / 2;
  const oy = entry.oy ?? srcH / 2;
  // Scale offsets to display size
  return { dx: -(ox / srcW) * displayW, dy: -(oy / srcH) * displayH };
}

export function getAtlas(): Record<string, AtlasEntry> | null {
  return cachedAtlas;
}

export function getSpritesheet(): MarkerSheet | null {
  return cachedSpritesheet;
}

export async function loadSpritesheetAndAtlas(): Promise<{
  spritesheet: MarkerSheet;
  atlas: Record<string, AtlasEntry>;
}> {
  const [spritesheet, atlas] = await Promise.all([loadSpritesheet(), loadMarkerAtlas()]);
  return { spritesheet, atlas };
}
