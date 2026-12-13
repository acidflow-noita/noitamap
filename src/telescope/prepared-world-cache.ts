import { OptionalCacheDatabase, warnCacheFailure } from "./cache-storage";

// A world is the eviction unit so its material data and scene cutouts live together.
// Store the inventory separately: eviction must never deserialize a lattice.
const storage = new OptionalCacheDatabase("noitamap-prepared-worlds", 1, db => {
  db.createObjectStore("parts");
  db.createObjectStore("worlds").createIndex("saved", "saved");
});
const MAX_AGE = 30 * 24 * 60 * 60 * 1000;

async function readPart<T>(db: IDBDatabase, world: string, part: string): Promise<T | undefined> {
  const value = await storage.read<T | undefined>(db.transaction("parts").objectStore("parts").get([world, part]));
  if (value !== undefined) performance.mark?.("noitamap.world.restore." + part.split("/")[0]);
  return value;
}

// The generation header can arrive hundreds of milliseconds before its
// last POI page. Read only named, versioned, camera-independent parts.
// Adoption is one-shot because a worker may transfer the resulting buffers.
type EarlyRead = { value: Promise<unknown>; release: () => void };
const early = new Map<string, EarlyRead>();
const readKey = (world: string, part: string) => JSON.stringify([world, part]);

export function primeWorldPart(world: string, part: string, signal: AbortSignal) {
  if (signal.aborted || !world || !part || typeof indexedDB === 'undefined') return;
  const key = readKey(world, part);
  const value = readWorldPart(world, part);
  const release = () => {
    clearTimeout(timeout);
    signal.removeEventListener('abort', release);
    if (early.get(key)?.release === release) early.delete(key);
  };
  const timeout = setTimeout(release, 5000);
  early.set(key, { value, release });
  signal.addEventListener('abort', release, { once: true });
  return release;
}

/** A CPU worker can restore a complete texture upload before the page copies
 * any raw Wang layer buffers across its boundary. */
export async function readWorldPart<T>(world: string, part: string): Promise<T | undefined> {
  if (typeof indexedDB === "undefined") return;
  const pending = early.size && early.get(readKey(world, part));
  if (pending) {
    pending.release();
    return pending.value as Promise<T | undefined>;
  }
  try { return await readPart<T>(await storage.open(), world, part); }
  catch (error) { warnCacheFailure("[World cache] Read failed", error); }
}

/** Read many native patches in a single transaction. Empty patches are valid hits. */
export async function readWorldParts<T>(world: string, prefix: string, keys: string[]): Promise<Map<string, T>> {
  const hits = new Map<string, T>();
  if (!keys.length || typeof indexedDB === 'undefined') return hits;
  try {
    const db = await storage.open(), store = db.transaction('parts').objectStore('parts');
    await Promise.all(keys.map(async key => {
      const value = await storage.read<T | undefined>(store.get([world, prefix + key]));
      if (value !== undefined) hits.set(key, value);
    }));
    if (hits.size) performance.mark?.('noitamap.world.restore.' + prefix.split('/')[0]);
  } catch (error) { warnCacheFailure('[World cache] Read failed', error); }
  return hits;
}

async function storeParts<T>(db: IDBDatabase, world: string, values: Iterable<[string, T]>, category: string) {
  let tx: IDBTransaction | undefined;
  try {
    tx = db.transaction(["parts", "worlds"], "readwrite");
    const done = storage.complete(tx);
    void done.catch(() => {});
    const parts = tx.objectStore("parts"), worlds = tx.objectStore("worlds");
    const saved = Date.now();
    for (const [part, value] of values) parts.put(value, [world, part]);
    worlds.put({ saved }, world);
    const expired = worlds.index("saved").openKeyCursor(IDBKeyRange.upperBound(saved - MAX_AGE, true));
    expired.onsuccess = () => {
      const row = expired.result;
      if (!row) return;
      // Nested arrays sort after strings, covering every part of this world.
      parts.delete(IDBKeyRange.bound([row.primaryKey], [row.primaryKey, []]));
      worlds.delete(row.primaryKey);
      row.continue();
    };
    await done;
    performance.mark?.("noitamap.world.saved." + category);
  } catch (error) {
    try { tx?.abort(); } catch { /* Already finished or aborted. */ }
    warnCacheFailure("[World cache] Write failed", error);
  }
}

/** Commit a region and touch the world inventory once, outside the draw path. */
export async function saveWorldParts<T>(world: string, prefix: string, values: Map<string, T>,
  waitFor: 'commit' | 'clone' = 'commit') {
  if (!values.size || typeof indexedDB === 'undefined') return;
  try {
    const records = Array.from(values, ([key, value]): [string, T] => [prefix + key, value]);
    // put() performs the structured clone before returning. The persistent
    // terrain worker can transfer its buffers then, while the transaction
    // commits in order. A short-lived worker must still wait for the commit.
    const pending = storeParts(await storage.open(), world, records, prefix.split('/')[0]);
    if (waitFor === 'commit') await pending;
  } catch (error) { warnCacheFailure('[World cache] Write failed', error); }
}

/** Values are complete, camera-independent buffers. A failed write is optional,
 * and IDB makes a replacement and its inventory update visible atomically. */
export async function preparedWorldPart<T>(world: string | undefined, part: string,
  build: () => Promise<T>, waitFor: 'commit' | 'clone' = 'commit'): Promise<T> {
  if (!world || typeof indexedDB === "undefined") return build();
  let db: IDBDatabase;
  try {
    db = await storage.open();
    const value = await readPart<T>(db, world, part);
    if (value !== undefined) return value;
  } catch (error) {
    warnCacheFailure("[World cache] Read failed", error);
    return build();
  }
  const value = await build();
  const pending = storeParts(db, world, [[part, value]], part.split("/")[0]);
  if (waitFor === 'commit') await pending;
  return value;
}
