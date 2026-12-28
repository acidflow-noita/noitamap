import { OptionalCacheDatabase } from './cache-storage';

interface ImageEntry<T> { key: string; blob: Blob; saved: number; meta: T }
type Link = [owner: string, key: string];

function groupRange(group: string) {
  return IDBKeyRange.bound([group + ':'], [group + ':\uffff']);
}

/** Compressed, disposable images. Byte accounting and ownership changes
 * happen in the same transaction in every tab. */
export class MapImageCache<T> {
  private readonly db: OptionalCacheDatabase;
  constructor(name: string, private readonly budget: number, private readonly trackOwners = false) {
    this.db = new OptionalCacheDatabase(name, trackOwners ? 2 : 1, (db, _tx, old) => {
      if (!old) {
        db.createObjectStore('images', { keyPath: 'key' }).createIndex('saved', 'saved');
        db.createObjectStore('usage');
      }
      if (trackOwners) db.createObjectStore('links').createIndex('key', 'key');
    });
  }
  prime() { void this.db.open().catch(() => {}); }
  private stores() {
    return this.trackOwners ? ['images', 'usage', 'links'] : ['images', 'usage'];
  }
  async get(key: string, owner?: string): Promise<ImageEntry<T> | undefined> {
    try {
      const db = await this.db.open();
      const entry = await this.db.read(db.transaction('images').objectStore('images').get(key));
      if (entry && owner) await this.claim(db, key, owner);
      return entry;
    } catch { return; }
  }
  private async claim(db: IDBDatabase, key: string, owner: string) {
    // Most warm reads already have a link and stay read-only.
    if (await this.db.read(db.transaction('links').objectStore('links').getKey([owner, key]))) return;
    const tx = db.transaction(this.stores(), 'readwrite');
    const done = this.db.complete(tx);
    void done.catch(() => {});
    const [exists, retired] = await Promise.all([
      this.db.read(tx.objectStore('images').getKey(key)), this.db.read(tx.objectStore('usage').get('retired/' + owner)),
    ]);
    if (exists && !retired) tx.objectStore('links').put({ key }, [owner, key]);
    await done;
  }
  async put(key: string, blob: Blob, meta: T, saved = Date.now(), owner?: string): Promise<void> {
    if (!blob.size || blob.size > this.budget) return;
    try {
      const db = await this.db.open();
      const tx = db.transaction(this.stores(), 'readwrite');
      const done = this.db.complete(tx);
      void done.catch(() => {});
      const images = tx.objectStore('images'), usage = tx.objectStore('usage');
      const [previous, bytes, retired] = await Promise.all([
        this.db.read(images.get(key)), this.db.read(usage.get('bytes')),
        owner && this.db.read(usage.get('retired/' + owner)),
      ]);
      if (retired || previous?.saved > saved) return;
      let total = (bytes || 0) - (previous?.blob.size || 0) + blob.size;
      images.put({ key, blob, meta, saved });
      if (owner) tx.objectStore('links').put({ key }, [owner, key]);
      if (total > this.budget) {
        const oldest = images.index('saved').openCursor();
        oldest.onsuccess = () => {
          const cursor = oldest.result;
          if (!cursor) return;
          total -= cursor.value.blob.size;
          if (this.trackOwners) {
            const links = tx.objectStore('links');
            const owners = links.index('key').getAllKeys(cursor.primaryKey);
            owners.onsuccess = () => { for (const link of owners.result) links.delete(link); };
          }
          cursor.delete();
          if (total > this.budget) cursor.continue();
          else usage.put(total, 'bytes');
        };
      }
      usage.put(total, 'bytes');
      await done;
    } catch { /* Rendering also works without browser storage. */ }
  }

  /** Read only the lightweight ownership keys before checking whether the
   * incoming catalogues reference any of the same bytes. */
  async retirementCandidates(group: string, active: string[]): Promise<Set<string>> {
    const db = await this.db.open();
    const links = await this.db.read(db.transaction('links').objectStore('links').getAllKeys(groupRange(group))) as Link[];
    return new Set(links.filter(([owner]) => !active.includes(owner)).map(([, key]) => key));
  }

  async retain(group: string, active: string[], checked: number, reused: Map<string, string[]>) {
    const db = await this.db.open();
    const tx = db.transaction(this.stores(), 'readwrite');
    const done = this.db.complete(tx);
    void done.catch(() => {});
    const images = tx.objectStore('images'), usage = tx.objectStore('usage'), links = tx.objectStore('links');
    const stateKey = 'active/' + group;
    const [prior, used, all] = await Promise.all([this.db.read(usage.get(stateKey)),
      this.db.read(usage.get('bytes')), this.db.read(links.getAllKeys(groupRange(group)))]);
    if (prior?.checked > checked) return;
    let bytes = used || 0;
    const removed = new Set<string>();
    const retired = new Set<string>(prior?.owners ?? []);
    for (const [owner, key] of all as Link[]) {
      if (active.includes(owner)) continue;
      retired.add(owner); removed.add(key); links.delete([owner, key]);
    }
    for (const owner of retired) if (!active.includes(owner)) usage.put(true, 'retired/' + owner);
    for (const owner of active) usage.delete('retired/' + owner);
    // A suspended tab can finish an old tile write after this transaction.
    // Keep its tombstone, even when the last blob was already evicted.
    usage.put({ owners: active, checked }, stateKey);
    await Promise.all([...removed].map(async key => {
      for (const owner of reused.get(key) ?? []) links.put({ key }, [owner, key]);
      if (await this.db.read(links.index('key').getKey(key))) return;
      const item = await this.db.read(images.get(key));
      if (item) { bytes -= item.blob.size; images.delete(key); }
    }));
    usage.put(bytes, 'bytes');
    await done;
  }
}
