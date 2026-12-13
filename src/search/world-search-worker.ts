import { saveWorldParts, readWorldPart } from '../telescope/prepared-world-cache';
import { textPart, validSearchText, type SavedText, type TextTable } from './world-text-cache';
import { POITextIndex } from './poi-text-index';

let index: POITextIndex | undefined;
let saving: TextTable | undefined;
let serial = 0;
self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'prepare') {
      const token = ++serial;
      const saved = await readWorldPart<SavedText>(data.world, textPart);
      if (serial !== token) return;
      if (!validSearchText(saved)) return self.postMessage({ type: 'prepared' });
      const start = performance.now();
      const { table, revision, order } = saved;
      index = new POITextIndex(table);
      self.postMessage({ type: 'prepared', saved: { revision, order, count: table.groups.length, buildMs: performance.now() - start } });
    } else if (data.type === 'build') {
      ++serial;
      const start = performance.now();
      index = new POITextIndex(data.table);
      saving = data.keep ? data.table : undefined;
      self.postMessage({ type: 'ready', buildMs: performance.now() - start });
    } else if (data.type === 'save' && saving) {
      const table = saving;
      saving = undefined;
      if (data.receipt) void saveWorldParts(data.world, textPart, new Map([['', { ...data.receipt, table }]]));
    } else if (data.type === 'query' && index) {
      const slots = index.search(data.terms);
      self.postMessage({ type: 'result', query: data.query, slots }, { transfer: [slots.buffer] });
    }
  } catch (error) {
    // A bad optional index never prevents a new build using the live rows.
    if (data.type === 'prepare') self.postMessage({ type: 'prepared' });
    else self.postMessage({ type: 'error', message: String(error) });
  }
};
