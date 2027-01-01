import { finalizeGeneration } from "./finalize-generation";
import { desktopInput } from './desktop-input';
import { restoreWallPoses } from './lukki-records';
import { packScenePages, type SharedPOIPages } from './generation-page';
import { storage, STORE_NAME, RENDER_STORE_NAME, SCENE_BITMAP_STORE_NAME, MAX_AGE_MS } from "./snapshot-storage";
import { warnCacheFailure } from "./cache-storage";
import { serializeTileLayer, restoreTileLayer, type CachedTileLayer } from "./tile-layer-cache";
import { telescopeCacheKey } from "./cache-identity";
import { generationSeason } from '../worldgen/generation-season';
import { obsoleteBakedSnapshot, snapshotRenderIds, snapshotWorldRenderIds } from "./baked-placements";
import { readReportInventorySnapshot, type ReportInventorySnapshot } from "../report-inventory";
import { generationMissing, expireGenerationCache, GENERATION_READ_WAIT_MS, matchesGenerationProof, readGenerationCache,
  writeGenerationCache, type GenerationProof, type PackedSnapshot } from './generation-cache-records';
/**
 * tile-cache.ts
 *
 * IndexedDB cache for telescope generation results.
 * Keyed by seed — stores raw tile buffers, biome data, and POIs.
 * Also stores rendered biome layer blobs per (pw, pvt) so cache hits skip
 * the ~1.5-2s of CPU-bound tile-overlay generation on reload.
 * Expires requested generations older than 30 days.
 */

const SCENE_BITMAP_PREFIX = "scene-rgba-v4/";

export interface CachedBiomeRender {
  /** "${cacheKey}|${pw},${pvt}" */
  renderKey: string;
  cacheKey: string;
  timestamp: number;
  pw: number;
  pvt: number;
  blob: Blob;
  minX: number;
  minY: number;
  osdWidth: number;
}

export interface CachedGeneration {
  bakedPublication?: string;
  sage?: unknown;
  reportInventory?: ReportInventorySnapshot;
  bakedMimicSpritesVersionByPW?: Record<number, number>;
  bakedPhysicsSpritesVersionByPW?: Record<number, number>;
  bakedCreatureSpritesVersionByPW?: Record<number, number>;
  bakedTempleShelves?: number[];
  bakedSettledCards?: number[];
  bakedWandPositionVersionByPW?: Record<number, number>;
  bakedTempleObjectVersionByPW?: Record<number, number>;
  bakedTrapRenderIds?: string[];
  bakedSpellRenderIds?: Record<number, string>;
  spellLandings?: Record<number, string>;
  lukkiPoses?: Record<number, string>;
  cacheKey: string;
  seed: number;
  dailySeed?: boolean;
  gameMode?: string;
  calendar?: { month: number; day: number };
  skyStartedAt?: number;
  orbs?: { x: number; y: number }[];
  startingLoadoutVersion?: number;
  timestamp: number;
  ngPlus: number;
  isNGP: boolean;
  worldSize: number;
  worldCenter: number;
  parallelWorlds: number[];
  tileLayers: CachedTileLayer[];
  biomeDataPixels: ArrayBuffer;
  biomeDataW: number;
  biomeDataH: number;
  // Older cache entries reconstruct these from the NG+ template once on read.
  ngPlusCells?: { walls?: Uint16Array; surface?: Uint16Array };
  poisByPW: Record<string, any[]>;
  pixelScenesByPW: Record<
    string,
    Array<{
      x: number;
      y: number;
      width: number;
      height: number;
      name: string;
      key: string;
      variantKey: string;
      imgData: ArrayBuffer | null;
    }>
  >;
}

const expiring = new Map<string, Promise<void>>();

// Some restricted browsing contexts expose indexedDB but throw on access.
function hasIndexedDB(): boolean {
  try { return typeof indexedDB !== "undefined"; } catch { return false; }
}

function openDB(): Promise<IDBDatabase> {
  return storage.open(GENERATION_READ_WAIT_MS);
}

export interface PreviousGeneration {
  cacheKey: string;
  seed: number;
  gameMode: string;
  ngPlus: number;
  skyStartedAt: number;
}

function readAheadMode() {
  if (typeof window === 'undefined' || typeof requestIdleCallback !== 'function' ||
      typeof cancelIdleCallback !== 'function' || typeof globalThis.crypto?.randomUUID !== 'function' ||
      !desktopInput(navigator)) return;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (memory !== undefined) return memory >= 8 ? 'full' : undefined;
  // Desktop Firefox omits deviceMemory. On a desktop with eight or more
  // logical processors, retain only a small compressed snapshot.
  if (navigator.hardwareConcurrency >= 8) return 'packed';
}

// Charge actual backing buffers and UTF-16 lengths. Object/slot sizes are
// engine-specific; reserve extra space and count shared values repeatedly.
// Reject exotic/cyclic data rather than walking an arbitrary object graph.
function snapshotBudget(packed: boolean) {
  // Reserve room for the additional references to at most 128 stored pages.
  let bytes = packed ? 16 * 1024 * 1024 - 2048 : 96 * 1024 * 1024;
  function fits(value: any, depth = 0): boolean {
    if (depth > 20 || (bytes -= 8) < 0) return false;
    if (value == null || typeof value === 'number' || typeof value === 'boolean') return true;
    if (typeof value === 'string') return (bytes -= 32 + 2 * value.length) >= 0;
    if (value instanceof ArrayBuffer) return (bytes -= 96 + value.byteLength) >= 0;
    if (ArrayBuffer.isView(value)) return (bytes -= 192 + value.buffer.byteLength) >= 0;
    if (typeof value !== 'object') return false;
    if (Array.isArray(value)) bytes -= 96 + value.length * 8;
    else if (Object.getPrototypeOf(value) === Object.prototype) bytes -= 96;
    else return false;
    if (bytes < 0) return false;
    for (const key in value) if (Object.hasOwn(value, key)) {
      bytes -= 24 + 2 * key.length;
      if (!fits(value[key], depth + 1)) return false;
    }
    return bytes >= 0;
  }
  return fits;
}

type Snapshot = { cacheKey: string; proof: GenerationProof } & (
  { entry: CachedGeneration } | { packed: PackedSnapshot<CachedGeneration> }
);
let previous: Snapshot | undefined;
let epoch = 0, expire: ReturnType<typeof setTimeout> | undefined;
function discardPrevious() {
  epoch++;
  previous = undefined;
  clearTimeout(expire);
}

// Published snapshots contain metadata only. Their archived loadout and
// encounter tables stay tied to the publication, regardless of the local day.
function fitsSeason(entry: Readonly<CachedGeneration>, season = generationSeason()) {
  if (!entry.tileLayers?.length || entry.bakedPublication) return true;
  const c = entry.calendar;
  // Older tabs saved the page's opening day even when a later scan used
  // a different season. Discard ambiguous live records conservatively.
  const saved = new Date(entry.timestamp);
  return !!c && Number.isInteger(c.month) && c.month >= 1 && c.month <= 12 &&
    Number.isInteger(c.day) && c.day >= 1 && c.day <= 31 && generationSeason(c) === season &&
    Number.isFinite(saved.getTime()) && generationSeason({ month: saved.getMonth() + 1, day: saved.getDate() }) === season;
}

/** Read A once from its committed cache during idle time after B finished.
 * The caller owns neither the snapshot nor any of its mutable subobjects.
 * Never block a fast switch on a pending background read. */
export function readAheadGeneration(identity: PreviousGeneration, signal: AbortSignal) {
  discardPrevious();
  const mode = readAheadMode();
  if (!mode || signal.aborted || document.hidden) return;
  const owner = epoch, fits = snapshotBudget(mode === 'packed');
  const current = () => owner === epoch && !signal.aborted && !document.hidden;
  const idle = requestIdleCallback(async () => {
    if (!current()) return;
    try {
      const db = await openDB();
      if (!current()) return;
      let proof: GenerationProof | undefined;
      let packed: PackedSnapshot<CachedGeneration> | undefined;
      const entry = await readGenerationCache<CachedGeneration>(storage, db, STORE_NAME, identity.cacheKey, undefined, {
        retain: mode === 'packed' ? snapshot => { packed = snapshot; } : undefined,
        accepts: header => header.seed === identity.seed && header.ngPlus === identity.ngPlus &&
          header.gameMode === identity.gameMode && header.skyStartedAt === identity.skyStartedAt &&
          header.isNGP === (identity.ngPlus > 0) && header.dailySeed === false && !header.bakedPublication &&
          fitsSeason(header) &&
          Array.isArray(header.tileLayers) && header.tileLayers.length > 0 &&
          Array.isArray(header.parallelWorlds) && header.parallelWorlds.length > 1 &&
          header.biomeDataPixels instanceof ArrayBuffer && Number.isSafeInteger(header.timestamp) &&
          header.timestamp <= Date.now() && Date.now() - header.timestamp <= MAX_AGE_MS,
        fits: part => current() && fits(part),
        verified: value => { proof = value; },
      });
      if (!current() || !proof) return;
      if (packed) previous = { cacheKey: identity.cacheKey, packed, proof };
      else if (entry) previous = { cacheKey: identity.cacheKey, entry, proof };
      else return;
      expire = setTimeout(discardPrevious, 60_000);
      performance.mark?.('noitamap.generation.previous-ready');
    } catch { /* Optional. The next request can use the ordinary reader. */ }
  });
  return () => {
    cancelIdleCallback(idle);
    if (owner === epoch) discardPrevious();
  };
}

export async function checkGenerationMiss(cacheKey: string) {
  if (!hasIndexedDB()) return false;
  const db = await openDB();
  return generationMissing(storage, db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME),
    telescopeCacheKey(cacheKey, true));
}

/**
 * Store a generation result in the cache.
 * Only stores raw data (buffers, biome pixels, POIs) — no canvas blobs.
 */
export async function cacheGeneration(cacheKey: string, seed: number, result: any, bakedPublication?: string,
  shared?: SharedPOIPages, trySave?: import("./pw-worker-pool").ParallelWorldWorkerPool["trySave"],
  inputs?: import('./snapshot-inputs').SnapshotInputs): Promise<void> {
  cacheKey = telescopeCacheKey(cacheKey);
  try {
    const db = await openDB();

    // Serialize tile layer raw buffers (no canvas blobs)
    const relay = trySave && shared && !bakedPublication ? inputs : undefined;
    const tileLayers: CachedTileLayer[] = relay ? [] : result.tileLayers.map(serializeTileLayer);

    // Store pixel scene metadata only. We deliberately do NOT serialise
    // imgElement/imgData anymore — those bytes are duplicated:
    //   - PIXEL_SCENE_DATA[key].imgElement holds them on the main thread
    //   - pixel_scene_bitmaps store holds the composited PNG-encoded blob
    // Persisting them here used to inflate each generation entry to many MB,
    // which made `getCachedGeneration` take ~2-3s on FF (per IDB read).
    const scenes = !relay && trySave && shared && !bakedPublication ? packScenePages(result.pixelScenesByPW) : undefined;
    const sceneGroups = (compact: boolean) => Object.fromEntries(
      Object.entries(result.pixelScenesByPW as Record<string, any[]>).map(([pw, rows]) => [
        pw, compact ? new Array(rows.length) : rows.map(({ x, y, width, height, name, key, variantKey }) =>
          ({ x, y, width, height, name, key, variantKey: variantKey || "", imgData: null })),
      ]));

    const entry: CachedGeneration = {
      cacheKey,
      bakedPublication,
      seed,
      dailySeed: result.dailySeed,
      gameMode: result.gameMode,
      calendar: result.calendar,
      skyStartedAt: result.skyStartedAt,
      orbs: result.biomeData?.orbs,
      startingLoadoutVersion: result.startingLoadoutVersion,
      timestamp: Date.now(),
      ngPlus: result.ngPlus,
      isNGP: result.isNGP,
      worldSize: result.worldSize,
      worldCenter: result.worldCenter,
      sage: result.sage,
      bakedMimicSpritesVersionByPW: result.bakedMimicSpritesVersionByPW,
      bakedPhysicsSpritesVersionByPW: result.bakedPhysicsSpritesVersionByPW,
      bakedCreatureSpritesVersionByPW: result.bakedCreatureSpritesVersionByPW,
      bakedTempleShelves: result.bakedTempleShelves,
      bakedSettledCards: result.bakedSettledCards,
      bakedWandPositionVersionByPW: result.bakedWandPositionVersionByPW,
      bakedTempleObjectVersionByPW: result.bakedTempleObjectVersionByPW,
      bakedTrapRenderIds: result.bakedTrapRenderIds,
      bakedSpellRenderIds: result.bakedSpellRenderIds,
      spellLandings: result.spellLandings,
      lukkiPoses: result.lukkiPoses,
      reportInventory: readReportInventorySnapshot(result.reportInventory, seed, result.parallelWorlds || [-1, 0, 1]) ?? undefined,
      parallelWorlds: result.parallelWorlds || [-1, 0, 1],
      tileLayers,
      biomeDataPixels: result.biomeData?.pixels
        ? new Uint32Array(result.biomeData.pixels).buffer
        : new ArrayBuffer(0),
      biomeDataW: result.biomeData?.w || result.worldSize,
      biomeDataH: result.biomeData?.h || 48,
      ...(result.ngPlus > 0 && { ngPlusCells: { walls: result.biomeData?.ngPlusWallCells,
        surface: result.biomeData?.ngPlusSurfaceCells } }),
      poisByPW: result.poisByPW,
      pixelScenesByPW: sceneGroups(!!relay || !!scenes),
    };

    const nonce = !bakedPublication && entry.dailySeed === false && result.worldCacheKey &&
      result.tileLayers.length && entry.parallelWorlds.length > 1 && readAheadMode() ? crypto.randomUUID() : undefined;
    if (trySave && shared && !bakedPublication) {
      const job = trySave(entry, shared, nonce, scenes, relay);
      if (job) {
        try {
          await job;
          if (relay) performance.mark?.('noitamap.generation.snapshot-relayed');
          performance.mark?.('noitamap.generation.snapshot-worker');
          return;
        } catch {
          shared = undefined;
        }
      }
      // A failed transfer or a busy pool leaves the original generation
      // intact. Recreate the worker-owned parts for the foreground retry.
      if (job || relay) entry.tileLayers = result.tileLayers.map(serializeTileLayer);
      if (scenes || relay) entry.pixelScenesByPW = sceneGroups(false);
    }
    if (await writeGenerationCache(storage, db, STORE_NAME, entry, Date.now() - MAX_AGE_MS, nonce, shared)) {
      console.log(`[TileCache] Cached generation for key ${cacheKey}`);
    }
  } catch (e) {
    warnCacheFailure("[TileCache] Failed to cache generation:", e);
  }
}

type GenerationPreview = Pick<CachedGeneration, 'seed' | 'skyStartedAt' | 'gameMode' | 'ngPlus'> & {
  groupSizes?: [string, number][];
  entrance?: { center: number; pixels: Uint32Array };
  worldSize?: number;
  parallelWorlds?: number[];
};

/**
 * Retrieve a cached generation, or null if not found / expired.
 * Restores raw data only — no blob deserialization needed.
 */
export async function getCachedGeneration(cacheKey: string,
  onTerrain?: (identity: GenerationPreview) => void,
  season = generationSeason(),
): Promise<any | null> {
  cacheKey = telescopeCacheKey(cacheKey);
  try {
    const db = await openDB();
    const accepts = (entry: Readonly<CachedGeneration>) => fitsSeason(entry, season);
    const notify = (header: Readonly<CachedGeneration>, groups?: [string, number][]) => {
      if (!onTerrain || header.bakedPublication || !header.tileLayers?.length ||
          !(Date.now() - header.timestamp <= MAX_AGE_MS)) return;
      const { seed, skyStartedAt, gameMode, ngPlus, worldSize, parallelWorlds } = header;
      // Only small metadata can start optional I/O. A preview consumer must
      // never acquire a mutable reference into the saved generation.
      const preview: GenerationPreview = { seed, skyStartedAt, gameMode, ngPlus };
      if (groups?.every(([key, count]) => key.length <= 32 && count <= 128 * 1024)) preview.groupSizes = groups;
      if (Number.isSafeInteger(worldSize) && worldSize > 0 && worldSize <= 512 &&
          Array.isArray(parallelWorlds) && parallelWorlds.length && parallelWorlds.length <= 128 &&
          parallelWorlds.every(pw => Number.isSafeInteger(pw) && Math.abs(pw) <= 1024)) {
        preview.worldSize = worldSize;
        preview.parallelWorlds = parallelWorlds.slice();
        // 12–14 KiB. No layer buffer, decoded image or mutable world reference
        // escapes the transaction before every POI page has been checked.
        if ((worldSize === 70 || worldSize === 64) && header.worldCenter === worldSize / 2 &&
            header.biomeDataPixels instanceof ArrayBuffer && header.biomeDataPixels.byteLength === worldSize * 48 * 4)
          preview.entrance = { center: header.worldCenter, pixels: new Uint32Array(header.biomeDataPixels.slice(0)) };
      }
      onTerrain(preview);
    };
    let entry: CachedGeneration | undefined;
    const mode = previous && readAheadMode();
    if (onTerrain && previous?.cacheKey === cacheKey && mode && (mode === 'full' || 'packed' in previous)) {
      // Drop our only reference before the first await: one foreground owner
      // can mutate/transfer these buffers; a sibling must do a fresh read.
      const snapshot = previous;
      discardPrevious();
      const owner = epoch;
      const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
      if (accepts('packed' in snapshot ? snapshot.packed.header.value : snapshot.entry) &&
          await matchesGenerationProof(storage, store, cacheKey, snapshot.proof).catch(() => false) && owner === epoch) {
        if ('packed' in snapshot) {
          entry = await readGenerationCache(storage, db, STORE_NAME, cacheKey, notify, undefined, snapshot.packed);
        } else {
          entry = snapshot.entry;
          notify(entry, Object.entries(entry.poisByPW).map(([world, pois]) => [world, pois.length]));
        }
        if (entry) performance.mark?.('noitamap.generation.previous-used');
      }
    }
    entry ??= await readGenerationCache<CachedGeneration>(storage, db, STORE_NAME, cacheKey, onTerrain && notify,
      undefined, undefined, accepts);

    if (!entry || obsoleteBakedSnapshot(entry.bakedPublication)) return null;
    if (Date.now() - entry.timestamp > MAX_AGE_MS) {
      if (!expiring.has(cacheKey)) {
        const pending = expireGenerationCache(storage, db, STORE_NAME, cacheKey, Date.now() - MAX_AGE_MS)
          .catch(error => warnCacheFailure("[TileCache] Failed to expire generation:", error))
          .finally(() => expiring.delete(cacheKey));
        expiring.set(cacheKey, pending);
      }
      return null;
    }

    // Restore tile layers with raw buffers (no canvas — overlays recomputed)
    const tileLayers = entry.tileLayers.map(restoreTileLayer);

    // Reconstruct biomeData with pixels, heavenPixels, and hellPixels
    let biomeData: any = { pixels: new Uint32Array(0), w: 0, h: 0 };
    if (entry.biomeDataPixels?.byteLength) {
      const pixels = new Uint32Array(entry.biomeDataPixels);
      // Older records may lack explicit biome dimensions.
      const w = (entry.biomeDataW > 0) ? entry.biomeDataW : entry.worldSize;
      const h = (entry.biomeDataH > 0) ? entry.biomeDataH : 48;
      const heavenPixels = new Uint32Array(pixels.length);
      const hellPixels = new Uint32Array(pixels.length);

      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          heavenPixels[y * w + x] = pixels[x % w]; // Repeat first row
          hellPixels[y * w + x] = pixels[(h - 1) * w + (x % w)]; // Repeat last row
        }
      }

      biomeData = { pixels, heavenPixels, hellPixels, orbs: entry.orbs, w, h, ...(entry.ngPlusCells && {
        ngPlusWallCells: entry.ngPlusCells.walls ?? new Uint16Array(),
        ngPlusSurfaceCells: entry.ngPlusCells.surface,
      }) };
    }
    // Restore pixel scene metadata + imgElement from cached RGBA data
    const pixelScenesByPW: Record<string, any[]> = {};
    for (const [pw, scenes] of Object.entries(entry.pixelScenesByPW)) {
      pixelScenesByPW[pw] = scenes.map((scene) => ({
        imgElement: scene.imgData ? new Uint8ClampedArray(scene.imgData) : null,
        x: scene.x,
        y: scene.y,
        width: scene.width,
        height: scene.height,
        name: scene.name,
        key: scene.key,
        variantKey: scene.variantKey || "",
      }));
    }

    const renderIds = snapshotWorldRenderIds(entry.bakedPublication);
    if (entry.lukkiPoses && renderIds) {
      for (const [pw, encoded] of Object.entries(entry.lukkiPoses))
        entry.lukkiPoses[+pw] = restoreWallPoses(encoded, renderIds[+pw], +pw);
    }
    console.log(`[TileCache] Cache hit for key ${cacheKey}`);
    return finalizeGeneration({
      cacheKey: entry.cacheKey,
      seed: entry.seed,
      dailySeed: entry.dailySeed,
      gameMode: entry.gameMode ?? "normal",
      calendar: entry.calendar,
      skyStartedAt: entry.skyStartedAt,
      startingLoadoutVersion: entry.startingLoadoutVersion,
      ngPlus: entry.ngPlus,
      isNGP: entry.isNGP,
      worldSize: entry.worldSize,
      worldCenter: entry.worldCenter,
      sage: entry.sage,
      bakedMimicSpritesVersionByPW: entry.bakedMimicSpritesVersionByPW,
      bakedPhysicsSpritesVersionByPW: entry.bakedPhysicsSpritesVersionByPW,
      bakedCreatureSpritesVersionByPW: entry.bakedCreatureSpritesVersionByPW,
      bakedTempleShelves: entry.bakedTempleShelves,
      bakedSettledCards: entry.bakedSettledCards,
      bakedWandPositionVersionByPW: entry.bakedWandPositionVersionByPW,
      bakedTempleObjectVersionByPW: entry.bakedTempleObjectVersionByPW,
      bakedTrapRenderIds: entry.bakedTrapRenderIds ?? snapshotRenderIds(entry.bakedPublication),
      bakedSpellRenderIds: entry.bakedSpellRenderIds ?? (entry.spellLandings ? undefined : renderIds),
      spellLandings: entry.spellLandings,
      lukkiPoses: entry.lukkiPoses,
      reportInventory: readReportInventorySnapshot(entry.reportInventory, entry.seed, entry.parallelWorlds || [-1, 0, 1]) ?? undefined,
      parallelWorlds: entry.parallelWorlds,
      biomeData,
      tileLayers,
      poisByPW: entry.poisByPW,
      pixelScenesByPW,
    });
  } catch (e) {
    warnCacheFailure("[TileCache] Failed to read cache:", e);
    return null;
  }
}

/**
 * Reset only the disposable Telescope database, keeping other databases
 * (including retained terrain), settings and authentication untouched.
 */
export async function clearCache(): Promise<boolean> {
  discardPrevious();
  try {
    await storage.reset();
    console.log("[TileCache] Cache cleared (generations + biome_renders + pixel_scene_bitmaps)");
    return true;
  } catch (e) {
    warnCacheFailure("[TileCache] Failed to clear cache:", e);
    return false;
  }
}

// ─── Biome render cache (rendered blobs per pw,pvt) ─────────────────────────

function renderKeyFor(cacheKey: string, pw: number, pvt: number): string {
  return `${cacheKey}|${pw},${pvt}`;
}

export async function getCachedBiomeRender(
  cacheKey: string,
  pw: number,
  pvt: number,
): Promise<CachedBiomeRender | null> {
  cacheKey = telescopeCacheKey(cacheKey);
  try {
    const db = await openDB();
    const tx = db.transaction(RENDER_STORE_NAME, "readonly");
    const req = tx.objectStore(RENDER_STORE_NAME).get(renderKeyFor(cacheKey, pw, pvt));
    const entry: CachedBiomeRender | undefined = await storage.read(req);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > MAX_AGE_MS) return null;
    return entry;
  } catch (e) {
    warnCacheFailure("[TileCache] Failed to read biome render cache:", e);
    return null;
  }
}

export async function cacheBiomeRender(
  cacheKey: string,
  pw: number,
  pvt: number,
  blob: Blob,
  geom: { minX: number; minY: number; osdWidth: number },
): Promise<void> {
  cacheKey = telescopeCacheKey(cacheKey);
  try {
    const db = await openDB();
    const entry: CachedBiomeRender = {
      renderKey: renderKeyFor(cacheKey, pw, pvt),
      cacheKey,
      timestamp: Date.now(),
      pw,
      pvt,
      blob,
      minX: geom.minX,
      minY: geom.minY,
      osdWidth: geom.osdWidth,
    };
    const tx = db.transaction(RENDER_STORE_NAME, "readwrite");
    tx.objectStore(RENDER_STORE_NAME).put(entry);
    await storage.complete(tx);
  } catch (e) {
    warnCacheFailure("[TileCache] Failed to cache biome render:", e);
  }
}

// ─── Pixel scene bitmap cache (seed-independent, by scene key) ─────────────

export interface CachedSceneBitmap {
  key: string;
  blob: Blob;
  width: number;
  height: number;
  timestamp: number;
}

export async function getCachedSceneBitmap(key: string): Promise<CachedSceneBitmap | null> {
  if (!hasIndexedDB()) return null;
  try {
    const db = await openDB();
    const tx = db.transaction(SCENE_BITMAP_STORE_NAME, "readonly");
    const req = tx.objectStore(SCENE_BITMAP_STORE_NAME).get(SCENE_BITMAP_PREFIX + key);
    const entry: CachedSceneBitmap | undefined = await storage.read(req);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > MAX_AGE_MS) return null;
    return { ...entry, key };
  } catch (e) {
    warnCacheFailure("[TileCache] Failed to read scene bitmap cache:", e);
    return null;
  }
}

/**
 * Bulk fetch many scene bitmaps in one IDB transaction. Far faster than N
 * single-key lookups in browsers with high per-transaction overhead (Brave, FF).
 */
export async function getCachedSceneBitmapsBulk(keys: string[]): Promise<Map<string, CachedSceneBitmap>> {
  if (!hasIndexedDB()) return new Map();
  const result = new Map<string, CachedSceneBitmap>();
  if (keys.length === 0) return result;
  try {
    const db = await openDB();
    // WebKit can spend milliseconds per miss even inside one transaction.
    // Read a bounded list of keys first on large scene batches. If the
    // store exceeds the limit, fall back to direct reads for every key.
    if (keys.length > 128) {
      const index = db.transaction(SCENE_BITMAP_STORE_NAME, "readonly").objectStore(SCENE_BITMAP_STORE_NAME);
      const limit = 4096;
      const names = await storage.read<IDBValidKey[]>(index.getAllKeys(undefined, limit + 1));
      if (names.length <= limit) {
        const known = new Set(names);
        keys = keys.filter(key => known.has(SCENE_BITMAP_PREFIX + key));
        if (!keys.length) return result;
      }
    }
    const tx = db.transaction(SCENE_BITMAP_STORE_NAME, "readonly");
    const store = tx.objectStore(SCENE_BITMAP_STORE_NAME);
    const now = Date.now();
    await Promise.all(
      keys.map(
        async (key) => {
          const entry = await storage.read<CachedSceneBitmap | undefined>(store.get(SCENE_BITMAP_PREFIX + key));
          if (entry && now - entry.timestamp <= MAX_AGE_MS) result.set(key, { ...entry, key });
        },
      ),
    );
  } catch (e) {
    warnCacheFailure("[TileCache] Failed bulk scene bitmap read:", e);
  }
  return result;
}

/**
 * Bulk fetch every cached biome render for a generation cacheKey in one IDB
 * transaction. Returns a map keyed by "pw,pvt".
 */
export async function getCachedBiomeRendersForKey(cacheKey: string): Promise<Map<string, CachedBiomeRender>> {
  cacheKey = telescopeCacheKey(cacheKey);
  const result = new Map<string, CachedBiomeRender>();
  try {
    const db = await openDB();
    const tx = db.transaction(RENDER_STORE_NAME, "readonly");
    const store = tx.objectStore(RENDER_STORE_NAME);
    const idxReq = store.index("cacheKey").getAll(cacheKey);
    const entries: CachedBiomeRender[] = await storage.read(idxReq);
    const now = Date.now();
    for (const e of entries) {
      if (now - e.timestamp <= MAX_AGE_MS) {
        result.set(`${e.pw},${e.pvt}`, e);
      }
    }
  } catch (e) {
    warnCacheFailure("[TileCache] Failed bulk biome render read:", e);
  }
  return result;
}

export async function getCachedSceneBitmapKeys(): Promise<Set<string>> {
  if (!hasIndexedDB()) return new Set();
  try {
    const db = await openDB();
    const tx = db.transaction(SCENE_BITMAP_STORE_NAME, "readonly");
    const req = tx.objectStore(SCENE_BITMAP_STORE_NAME).getAllKeys();
    const keys: IDBValidKey[] = await storage.read(req);
    return new Set(keys.filter((key): key is string => typeof key === 'string' && key.startsWith(SCENE_BITMAP_PREFIX))
      .map(key => key.slice(SCENE_BITMAP_PREFIX.length)));
  } catch (e) {
    warnCacheFailure("[TileCache] Failed to read scene bitmap keys:", e);
    return new Set();
  }
}

async function writeSceneBitmaps(entries: CachedSceneBitmap[]): Promise<void> {
  if (!entries.length || !hasIndexedDB()) return;
  try {
    const db = await openDB();
    const tx = db.transaction(SCENE_BITMAP_STORE_NAME, "readwrite");
    const store = tx.objectStore(SCENE_BITMAP_STORE_NAME);
    for (const entry of entries) {
      store.put({ ...entry, key: SCENE_BITMAP_PREFIX + entry.key });
      store.delete("scene-rgba-v3/" + entry.key);
      store.delete(entry.key);
    }
    await storage.complete(tx);
  } catch (e) {
    warnCacheFailure("[TileCache] Failed to cache scene bitmap:", e);
  }
}

export async function cacheSceneBitmap(key: string, blob: Blob, width: number, height: number): Promise<void> {
  return writeSceneBitmaps([{ key, blob, width, height, timestamp: Date.now() }]);
}

// Separate pre-attachment entrance writes from worker encodes that arrive
// after the first paint. Keep each wave behind one bounded transaction.
export function createSceneBitmapBatch() {
  let entries: CachedSceneBitmap[] = [];
  let bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish!: () => void;
  let committed = Promise.resolve();
  let delay = 500; // A cancelled generation might never attach.

  function flush() {
    delay = 32; // Late PNGs usually arrive in a burst over a few frames.
    if (entries.length) {
      clearTimeout(timer);
      void writeSceneBitmaps(entries).then(finish, finish);
      entries = [];
      bytes = 0;
    }
    return committed;
  }

  function write(key: string, blob: Blob, width: number, height: number) {
    if (!hasIndexedDB()) return Promise.resolve();
    if (entries.length >= 48 || bytes + blob.size > 2 * 1024 * 1024) {
      void flush();
      return cacheSceneBitmap(key, blob, width, height);
    }
    if (!entries.length) {
      committed = new Promise<void>(resolve => { finish = resolve; });
      timer = setTimeout(flush, delay);
    }
    entries.push({ key, blob, width, height, timestamp: Date.now() });
    bytes += blob.size;
    return committed;
  }

  return { write, flush };
}
