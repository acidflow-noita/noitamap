import { createGenerationCheckpoint } from './generation-task';
import { useParallelPipeline } from './parallel-pipeline';
import { PAGE_ITEMS, packGenerationPage, unpackGenerationPage, type GenerationPage, type SharedPOIPages } from './generation-page';
import { startLayerPacking, startLayerRestore, type GenerationLayer, type LayerRuns } from './generation-layer-runs';
import type { OptionalCacheDatabase } from './cache-storage';

// Array keys cannot collide with the string keys used by older builds. Keep
// the same object store/schema so clearing and expiry also cover these pages.
const FORMAT = 'generation-pages-v1';
// Keep the physical key prefix unchanged. Old readers reject a v2 header
// and an old writer still replaces every page in the same transaction.
const COMPACT = 'generation-pages-v2';
const WRITE_DEPTH = 2;
const READ_BATCH = 4;
const READ_DEPTH = 4;
const COMPACT_READ_DEPTH = 8;
// The desktop viewer can queue an ordinary three-world snapshot (about
// 48 pages) in one pass. Each callback still receives at most four pages.
const DESKTOP_READ_DEPTH = 16;
// A reload can queue behind a generation transaction from another document.
// Reading the full seed snapshot is worth waiting longer for than one bitmap.
export const GENERATION_READ_WAIT_MS = 30_000;
const sections = ['poisByPW', 'pixelScenesByPW'] as const;
type Section = typeof sections[number];
interface GenerationEntry {
  cacheKey: string;
  timestamp: number;
  bakedPublication?: string;
  tileLayers?: GenerationLayer[];
  poisByPW: Record<string, unknown[]>;
  pixelScenesByPW: Record<string, unknown[]>;
}
type PageKey = [string, string, number];
interface ArrayPlan { section: Section; world: string; length: number }
interface Header<T extends GenerationEntry> {
  cacheKey: PageKey;
  timestamp: number;
  format: typeof FORMAT | typeof COMPACT;
  layerRuns?: LayerRuns;
  pageItems: number;
  value: T;
  arrays: ArrayPlan[];
  nonce?: string;
}
interface Page { cacheKey: PageKey; timestamp: number; values: GenerationPage }
const key = (cacheKey: string, page: number): PageKey => [FORMAT, cacheKey, page];
const range = (cacheKey: string, first = -1, last = Number.MAX_SAFE_INTEGER) =>
  IDBKeyRange.bound(key(cacheKey, first), key(cacheKey, last));

/** Generated inputs stay owned by the completed generation. Slice only the
 * page being saved; never stringify or clone the entire POI graph first. */
export function* generationCacheRecords<T extends GenerationEntry>(entry: T, shared?: SharedPOIPages,
  sharedScenes?: SharedPOIPages, prepared?: LayerRuns): Generator<Page | Header<T>> {
  const arrays: ArrayPlan[] = [];
  const value = { ...entry };
  const pack = entry.bakedPublication || prepared ? undefined : startLayerPacking(entry.tileLayers);
  let layerRuns = prepared;
  let page = 0;
  for (const section of sections) {
    const read = section === 'poisByPW' ? shared : sharedScenes;
    value[section] = Object.fromEntries(Object.keys(entry[section]).map(world => [world, []]));
    for (const [world, values] of Object.entries(entry[section])) {
      arrays.push({ section, world, length: values.length });
      for (let offset = 0; offset < values.length; offset += PAGE_ITEMS) {
        layerRuns ??= pack?.();
        yield { cacheKey: key(entry.cacheKey, page++), timestamp: entry.timestamp,
          values: read ? read(world, offset)
            : packGenerationPage(values.slice(offset, offset + PAGE_ITEMS), world, offset) };
      }
    }
  }
  // A compact reader expands at most one chunk per page. If a sparse
  // inventory cannot carry the prepared layout, abort this worker write
  // and let the owner retry from its intact layers.
  if (prepared && (entry.bakedPublication || !startLayerRestore(entry.tileLayers, prepared, page)))
    throw new Error('Incompatible packed snapshot layout');
  const header: Header<T> = { cacheKey: key(entry.cacheKey, -1), timestamp: entry.timestamp,
    format: FORMAT, pageItems: PAGE_ITEMS, value, arrays };
  if (layerRuns && entry.tileLayers) {
    header.format = COMPACT;
    header.layerRuns = layerRuns;
    value.tileLayers = entry.tileLayers.map(layer => ({ ...layer, buffer: null }));
  }
  yield header;
}

/** Refill a bounded queue from success microtasks, while the transaction is
 * active. One small clone per completion leaves room for input and overlaps
 * the next put with encoding. A timer yield would close the transaction.
 * A failed page rolls back both replacement and deletion. */
export async function writeGenerationCache<T extends GenerationEntry>(
  storage: OptionalCacheDatabase, db: IDBDatabase, storeName: string, entry: T, validSince = 0,
  nonce?: string, shared?: SharedPOIPages, writeDepth = WRITE_DEPTH, sharedScenes?: SharedPOIPages,
  prepared?: LayerRuns,
): Promise<boolean> {
  const transaction = db.transaction(storeName, 'readwrite');
  const complete = storage.complete(transaction);
  // A request/encoding error can reject before the transaction's abort event.
  // Observe both immediately, preserving the original error for the caller.
  void complete.catch(() => {});
  try {
    const store = transaction.objectStore(storeName);
    if (entry.bakedPublication) {
      const saved = await storage.read<Header<T> | undefined>(store.get(key(entry.cacheKey, -1)));
      if (saved?.format === FORMAT && saved.timestamp >= validSince && saved.value?.bakedPublication === entry.bakedPublication) {
        await complete;
        return false;
      }
    }
    await storage.read(store.delete(range(entry.cacheKey)));
    const pending: Promise<unknown>[] = [];
    for (const record of generationCacheRecords(entry, shared, sharedScenes, prepared)) {
      if (nonce && 'format' in record) {
        // Sort the witness between the header and page 0. All writers, even
        // older ones, remove it when replacing or expiring this generation.
        record.nonce = nonce;
        store.put({ cacheKey: [...record.cacheKey, nonce] });
      }
      const request = storage.read(store.put(record));
      // A later synchronous clone failure also aborts already queued pages.
      void request.catch(() => {});
      pending.push(request);
      if (pending.length === writeDepth) await pending.shift();
    }
    await Promise.all(pending);
    // Older builds safely miss this generation instead of reading a manifest
    // as a complete result. New builds continue to read untouched legacy keys.
    store.delete(entry.cacheKey);
    await complete;
    return true;
  } catch (error) {
    try { transaction.abort(); } catch { /* already finished/aborted */ }
    await complete.catch(() => {});
    throw error;
  }
}

export interface GenerationProof { nonce: string; pages: number }

/** Validate the atomic write and page continuity without cloning the header's
 * terrain buffers. A missing witness, replacement or partial eviction misses. */
export async function matchesGenerationProof(storage: OptionalCacheDatabase, store: IDBObjectStore,
  cacheKey: string, proof: GenerationProof) {
  const keys = await storage.read(store.getAllKeys(range(cacheKey), proof.pages + 3));
  return keys.length === proof.pages + 2 && keys.every((k, i) => Array.isArray(k) &&
    k[0] === FORMAT && k[1] === cacheKey && k[2] === (i < 2 ? -1 : i - 2) &&
    (i === 1 ? k.length === 4 && k[3] === proof.nonce : k.length === 3));
}

/** Stored pages are one-shot inputs. Defer expansion and full payload
 * validation until a foreground owner has rechecked the atomic witness. */
export interface PackedSnapshot<T extends GenerationEntry> {
  header: Header<T>;
  records: Page[];
}
interface ReadAhead<T extends GenerationEntry> {
  retain?(snapshot: PackedSnapshot<T>): void;
  accepts(header: T): boolean;
  fits(value: unknown): boolean;
  verified(proof: GenerationProof): void;
}

/** Expire one requested generation, never scan/clone the entire cache. Read
 * timestamps inside the write transaction so a newer tab's replacement wins.
 * Legacy and paged records can coexist; neither may expire the other's newer
 * data. Pre-v14 databases with duplicated raw scene pixels are retired whole. */
export async function expireGenerationCache(
  storage: OptionalCacheDatabase, db: IDBDatabase, storeName: string, cacheKey: string, cutoff: number,
): Promise<void> {
  const transaction = db.transaction(storeName, 'readwrite');
  const complete = storage.complete(transaction);
  void complete.catch(() => {});
  try {
    const store = transaction.objectStore(storeName);
    const header = await storage.read<Header<GenerationEntry> | undefined>(store.get(key(cacheKey, -1)));
    if (header && header.timestamp < cutoff) await storage.read(store.delete(range(cacheKey)));
    const legacy = await storage.read<GenerationEntry | undefined>(store.get(cacheKey));
    if (legacy && legacy.timestamp < cutoff) await storage.read(store.delete(cacheKey));
    await complete;
  } catch (error) {
    try { transaction.abort(); } catch { /* already finished/aborted */ }
    await complete.catch(() => {});
    throw error;
  }
}

/** A toolbar edit may ask about the two physical keys. Neither request
 * clones the stored world, its POIs or even its header into the page. */
export async function generationMissing(storage: OptionalCacheDatabase, store: IDBObjectStore, cacheKey: string) {
  const [header, legacy] = await Promise.all([
    storage.read(store.getKey(key(cacheKey, -1)), GENERATION_READ_WAIT_MS),
    storage.read(store.getKey(cacheKey), GENERATION_READ_WAIT_MS),
  ]);
  return header === undefined && legacy === undefined;
}

/** All pages are read in one snapshot transaction: another tab cannot replace
 * the header or a later page halfway through this read. Missing/malformed
 * pages are cache misses, never partially usable generation results. */
export async function readGenerationCache<T extends GenerationEntry>(
  storage: OptionalCacheDatabase, db: IDBDatabase, storeName: string, cacheKey: string,
  onHeader?: (header: Readonly<T>, groups?: [string, number][]) => void,
  ahead?: ReadAhead<T>, saved?: PackedSnapshot<T>,
  accepts?: (entry: Readonly<T>) => boolean,
): Promise<T | undefined> {
  const store = saved ? undefined : db.transaction(storeName, 'readonly').objectStore(storeName);
  const header = saved ? saved.header :
    await storage.read<Header<T> | undefined>(store!.get(key(cacheKey, -1)), GENERATION_READ_WAIT_MS);
  if (ahead && (!header?.nonce || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(header.nonce) ||
      header.pageItems !== PAGE_ITEMS || header.timestamp !== header.value?.timestamp)) return;
  if (!header?.format) {
    const legacy = store && await storage.read<T | undefined>(store.get(cacheKey), GENERATION_READ_WAIT_MS);
    return legacy && accepts && !accepts(legacy) ? undefined : legacy;
  }
  if ((header.format !== FORMAT && header.format !== COMPACT) || header.value?.cacheKey !== cacheKey || !Array.isArray(header.arrays)
    || !Number.isSafeInteger(header.pageItems) || header.pageItems < 1) return;
  const value = header.value;
  // Reject obsolete inputs before requesting POI pages or publishing a preview.
  if (accepts && !accepts(value)) return;
  if (ahead && (header.arrays.length > 128 || !ahead.accepts(value) || !ahead.fits(header))) return;
  if (!value.poisByPW || !value.pixelScenesByPW) return;
  const counts = { poisByPW: new Map<string, number>(), pixelScenesByPW: new Map<string, number>() };
  let pages = 0;
  for (const plan of header.arrays) {
    if (!plan) return;
    const { section, world, length } = plan;
    if (!sections.includes(section) || typeof world !== 'string' || !Number.isInteger(length) ||
        length < 0 || length > 0xffffffff || counts[section].has(world) ||
        !Object.hasOwn(value[section] ?? {}, world) || !Array.isArray(value[section][world]) || value[section][world].length) return;
    counts[section].set(world, length);
    pages += Math.ceil(length / header.pageItems);
  }
  for (const section of sections) for (const world in value[section])
    if (Object.hasOwn(value[section], world) && !counts[section].has(world)) return;
  const compact = header.format === COMPACT;
  if (ahead?.retain && (!compact || pages > 128)) return;
  if (saved && (!compact || saved.records.length !== pages || ahead)) return;
  const retained: Page[] | undefined = ahead?.retain ? [] : undefined;
  const checkpoint = saved && createGenerationCheckpoint();
  const decode = !saved && compact && !ahead && onHeader && useParallelPipeline()
    ? createGenerationCheckpoint() : undefined;
  const restoreLayer = compact ? startLayerRestore(value.tileLayers, header.layerRuns, pages,
    ahead && (buffer => ahead.fits(buffer))) : undefined;
  if (compact ? !restoreLayer || header.timestamp !== value.timestamp : header.layerRuns !== undefined) return;
  // While the main thread decodes one range, IDB can fetch the next few.
  // Keep individual events small and never prefetch past the last page.
  // Idle snapshots still consult their cancellation and memory guards before
  // issuing each single-page read.
  const pending: Promise<Page[]>[] = [];
  const depth = ahead ? 1 : decode ? DESKTOP_READ_DEPTH : compact ? COMPACT_READ_DEPTH : READ_DEPTH;
  const width = ahead ? 1 : READ_BATCH;
  let page = 0, issued = 0;
  let batch: Page[] = [];
  function fillQueue() {
    while (store && pending.length < depth && issued < pages) {
      const end = Math.min(issued + width, pages);
      const request = storage.read<Page[]>(store.getAll(range(cacheKey, issued, end - 1), end - issued), GENERATION_READ_WAIT_MS);
      // A malformed earlier range may end the read before this settles.
      void request.catch(() => {});
      pending.push(request);
      issued = end;
    }
  }
  // A restore callback may synchronously prepare graphics. Start the
  // next reads first so IndexedDB can work during that setup. Keep the
  // same four-page event size and never expand an idle read speculatively.
  if (compact && !ahead) fillQueue();
  // Only a hint for independent reads. Use the eventual Object.entries order,
  // even when pages in the manifest were saved in a different order.
  if (onHeader) {
    const groups = header.arrays.length <= 128
      ? Object.keys(value.poisByPW).map((world): [string, number] => [world, counts.poisByPW.get(world)!])
      : undefined;
    onHeader(value, groups);
  }
  for (const { section, world, length } of header.arrays) {
    for (let offset = 0; offset < length;) {
      if (!batch.length) {
        if (saved) {
          // IDB normally supplies a task boundary between page groups.
          // Retained input still yields to the camera and user events.
          const pause = checkpoint?.();
          if (pause) await pause;
          batch = saved.records.slice(page, page + width);
        } else {
          fillQueue();
          batch = await pending.shift()!;
        }
        if (batch.length !== Math.min(width, pages - page)) return;
      }
      const record = batch.shift();
      if (!record || record.cacheKey?.[2] !== page++ || record.timestamp !== header.timestamp) return;
      const count = Math.min(header.pageItems, length - offset);
      if (retained) {
        if (!ahead!.fits(record)) return;
        retained.push(record);
        offset += count;
        continue;
      }
      // Once the final range is queued no more reads require an active
      // IDB transaction. The remaining batches may already be resolved.
      // Let the opening camera and input run between CPU decode slices.
      if (decode && issued === pages) {
        const pause = decode();
        if (pause) await pause;
      }
      if (restoreLayer && !restoreLayer()) return;
      const values = unpackGenerationPage(record.values, world, offset, count);
      if (!values || (ahead && (page > 128 || !ahead.fits(values)))) return;
      value[section][world].push(...values);
      offset += values.length;
    }
  }
  if (ahead) {
    const proof = { nonce: header.nonce!, pages: page };
    if (!store || !await matchesGenerationProof(storage, store, cacheKey, proof)) return;
    ahead.verified(proof);
    if (retained) {
      ahead.retain!({ header, records: retained });
      return; // Never expose the unexpanded header as a generation.
    }
  }
  return value;
}
