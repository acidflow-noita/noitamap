import { saveWorldParts, readWorldPart } from '../telescope/prepared-world-cache';
import { textPart, validSearchText, type SavedText, type TextTable } from './world-text-cache';
import { POITextIndex } from './poi-text-index';

type Session = { index?: POITextIndex; saving?: TextTable; serial: number };
const sessions = new Map<number, Session>();

self.onmessage = async ({ data }) => {
  const slot = data.slot ?? 0;
  if (data.type === 'close') { sessions.delete(slot); return; }
  const session = sessions.get(slot) ?? { serial: 0 };
  sessions.set(slot, session);
  const send = (message: object, transfer: Transferable[] = []) => {
    self.postMessage({ ...message, slot }, { transfer });
  };
  try {
    if (data.type === 'prepare') {
      const token = ++session.serial;
      const saved = await readWorldPart<SavedText>(data.world, textPart);
      if (session.serial !== token || sessions.get(slot) !== session) return;
      if (!validSearchText(saved)) return send({ type: 'prepared' });
      const start = performance.now();
      const { table, revision, order } = saved;
      session.index = new POITextIndex(table);
      send({ type: 'prepared', saved: { revision, order, count: table.groups.length, buildMs: performance.now() - start } });
    } else if (data.type === 'build') {
      ++session.serial;
      const start = performance.now();
      session.index = new POITextIndex(data.table);
      session.saving = data.keep ? data.table : undefined;
      send({ type: 'ready', buildMs: performance.now() - start });
    } else if (data.type === 'save' && session.saving) {
      const table = session.saving;
      session.saving = undefined;
      if (data.receipt) void saveWorldParts(data.world, textPart, new Map([['', { ...data.receipt, table }]]));
    } else if (data.type === 'query' && session.index) {
      const slots = session.index.search(data.terms);
      send({ type: 'result', query: data.query, slots }, [slots.buffer]);
    }
  } catch (error) {
    // A bad optional index never prevents a new build using the live rows.
    if (sessions.get(slot) !== session) return;
    if (data.type === 'prepare') send({ type: 'prepared' });
    else send({ type: 'error', message: String(error) });
  }
};
