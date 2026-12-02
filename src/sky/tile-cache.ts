import { OptionalCacheDatabase } from '../telescope/cache-storage';

// These are the sky pixels added to the captured tile. The capture itself
// already lives in the HTTP cache. Keep a bounded set across all seeds.
const maxEntries = 96;
const storage = new OptionalCacheDatabase('noitamap-sky-tiles', 1, db => {
  db.createObjectStore('tiles').createIndex('saved', 'saved');
}, 200);

export class SkyTileCache {
  private readonly keys: Promise<Set<string>>;
  private writes = 0;
  private disabled = false;

  constructor() {
    this.keys = storage.open().then(db =>
      storage.read(db.transaction('tiles').objectStore('tiles').getAllKeys())
    ).then(keys => new Set(keys.map(String))).catch(() => {
      this.disabled = true;
      return new Set<string>();
    });
  }

  // undefined means a miss. null is a known terrain-only tile.
  async read(key: string): Promise<ImageBitmap | null | undefined> {
    if (!(await this.keys).has(key)) return;
    try {
      const db = await storage.open();
      const entry = await storage.read(db.transaction('tiles').objectStore('tiles').get(key));
      if (entry) return entry.image ? await createImageBitmap(entry.image) : null;
    } catch { /* Repaint if the browser evicts or cannot decode a tile. */ }
  }

  async remember(key: string, canvas?: OffscreenCanvas) {
    if (this.disabled || this.writes >= 4) return;
    this.writes++;
    try {
      // convertToBlob snapshots the canvas before its bitmap is transferred.
      const image = canvas ? await canvas.convertToBlob({ type: 'image/png' }) : null;
      const db = await storage.open();
      const tx = db.transaction('tiles', 'readwrite');
      const store = tx.objectStore('tiles');
      store.put({ saved: Date.now(), image }, key);
      let evicted: IDBValidKey | undefined;
      const count = store.count();
      count.onsuccess = () => {
        if (count.result <= maxEntries) return;
        const oldest = store.index('saved').openKeyCursor();
        oldest.onsuccess = () => {
          if (oldest.result) {
            evicted = oldest.result.primaryKey;
            store.delete(evicted);
          }
        };
      };
      await storage.complete(tx);
      const keys = await this.keys;
      keys.add(key);
      if (evicted !== undefined) keys.delete(String(evicted));
    } catch { this.disabled = true; }
    finally { this.writes--; }
  }
}
