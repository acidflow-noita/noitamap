import { OptionalCacheDatabase } from './cache-storage';
import { GENERATION_READ_WAIT_MS, writeGenerationCache } from './generation-cache-records';
import { GENERATION_PAGE_STRIDE, PAGE_ITEMS, type GenerationPage, type SharedPOIPages } from './generation-page';
import type { CachedGeneration } from './tile-cache';
import { overlapSnapshot, readSnapshotInputs, type SnapshotInputs } from './snapshot-inputs';

const DB_NAME = "noitamap-telescope";
const DB_VERSION = 14; // invalidate scene pixels/geometry derived from raw asset fallbacks
export const STORE_NAME = "generations";
export const RENDER_STORE_NAME = "biome_renders";
export const SCENE_BITMAP_STORE_NAME = "pixel_scene_bitmaps";
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

// Older schemas contain invalid geometry and, before v9, duplicate raw scene
// pixels. Retire their database before opening stores; do not read or delete
// those potentially huge values inside an upgrade transaction. Valid v14
// caches are reused, so this change does not cold-start existing users.
export const storage = new OptionalCacheDatabase(DB_NAME, DB_VERSION, db => {
  if (!db.objectStoreNames.contains(STORE_NAME)) {
    db.createObjectStore(STORE_NAME, { keyPath: "cacheKey" });
  }
  if (!db.objectStoreNames.contains(RENDER_STORE_NAME)) {
    const renderStore = db.createObjectStore(RENDER_STORE_NAME, { keyPath: "renderKey" });
    renderStore.createIndex("cacheKey", "cacheKey", { unique: false });
  }
  if (!db.objectStoreNames.contains(SCENE_BITMAP_STORE_NAME)) {
    db.createObjectStore(SCENE_BITMAP_STORE_NAME, { keyPath: "key" });
  }
}, undefined, undefined, 14);

// The compact pages already own the scene metadata and POI records. Keep
// just the array sizes in the manifest and transfer the scene buffers once.
export function packedSnapshot(entry: CachedGeneration, shared: SharedPOIPages, nonce?: string,
  scenes?: ReturnType<typeof import('./generation-page').packScenePages>, inputs?: SnapshotInputs) {
  const pages = new Map<string, GenerationPage[]>();
  const poisByPW: CachedGeneration['poisByPW'] = {};
  for (const [world, pois] of Object.entries(entry.poisByPW)) {
    const group: GenerationPage[] = [];
    if (!inputs) for (let offset = 0; offset < pois.length; offset += PAGE_ITEMS) group.push(shared(world, offset));
    pages.set(world, group);
    // Only lengths and group order are written to the snapshot manifest.
    poisByPW[world] = new Array(pois.length);
  }
  return { entry: { ...entry, poisByPW }, pages, nonce, scenes, inputs };
}

export type SnapshotPacket = ReturnType<typeof packedSnapshot>;

export async function writePackedSnapshot({ entry, pages, nonce, scenes, inputs }: SnapshotPacket) {
  // Claim the four worker packets only after their ports have arrived.
  // Validate the full set before opening the single write transaction.
  const [opening, source] = await Promise.all([
    overlapSnapshot && inputs ? storage.open(GENERATION_READ_WAIT_MS) : undefined,
    inputs && readSnapshotInputs(inputs, entry),
  ]);
  if (source) entry.tileLayers = source.layers;
  const db = opening ?? await storage.open(GENERATION_READ_WAIT_MS);
  const reader = (groups: Map<string, GenerationPage[]>, counts: Record<string, unknown[]>): SharedPOIPages => (world, offset) => {
    const page = groups.get(world)?.[offset / PAGE_ITEMS];
    const length = Math.min(PAGE_ITEMS, counts[world].length - offset);
    if (!page || (Array.isArray(page) ? page.length !== length : page.world !== world || page.offset !== offset ||
        page.data.length !== length * GENERATION_PAGE_STRIDE)) throw new Error('Incomplete snapshot page');
    return page;
  };
  const placements = source?.scenes ?? scenes;
  return writeGenerationCache(storage, db, STORE_NAME, entry, Date.now() - MAX_AGE_MS, nonce,
    reader(source?.pages ?? pages, entry.poisByPW), 16, placements && reader(placements, entry.pixelScenesByPW),
    source?.runs);
}
