import { sameSearchText, type TextReceipt } from './world-text-cache';
import { openingWorker } from '../opening-workers';
import { POITextTable } from './poi-text-index';

type SearchSlot = {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: (() => void) | null;
  postMessage(message: object, transfer?: Transferable[]): void;
  open(): SearchSlot;
  close(): void;
};
let active: SearchSlot | undefined;

// On a revisit the current index still serves the displayed map while the
// next index opens. Give the new request its own slot on the same thread.
// Closing either owner cannot terminate the other or deliver a late reply.
function startSearchThread(): SearchSlot {
  const worker = openingWorker('search');
  const slots = new Map<number, SearchSlot>();
  let next = 0;
  function open() {
    const id = next++;
    const slot: SearchSlot = {
      onmessage: null, onerror: null, open,
      postMessage(message, transfer) {
        if (!slots.has(id)) return;
        const packet = id ? { ...message, slot: id } : message;
        if (transfer) worker.postMessage(packet, transfer);
        else worker.postMessage(packet);
      },
      close() {
        if (!slots.delete(id)) return;
        if (active === slot) active = undefined;
        if (slots.size) worker.postMessage({ type: 'close', slot: id });
        else worker.terminate();
      },
    };
    slots.set(id, slot);
    return slot;
  }
  worker.onmessage = event => slots.get(event.data.slot ?? 0)?.onmessage?.(event);
  worker.onerror = worker.onmessageerror = () => {
    const lost = [...slots.values()];
    slots.clear();
    if (active && lost.includes(active)) active = undefined;
    worker.terminate();
    for (const slot of lost) slot.onerror?.();
  };
  return open();
}

type Prepared = TextReceipt & { count: number; buildMs: number };
type Opening = {
  world: string;
  worker: SearchSlot;
  ready: Promise<Prepared | undefined>;
  report(value?: Prepared): void;
  detach(): void;
  close(): void;
};
let opening: Opening | undefined;

/** Let the search thread read its own dictionary under the large generation
 * transaction. Only the matching confirmed world can adopt this worker. */
export function primeSearchText(world: string, signal: AbortSignal) {
  if (!world || signal.aborted || typeof Worker === 'undefined' || typeof indexedDB === 'undefined') return;
  opening?.close();
  let worker: SearchSlot;
  try { worker = active?.open() ?? startSearchThread(); } catch { return; }
  let report!: Opening['report'];
  const ready = new Promise<Prepared | undefined>(resolve => { report = resolve; });
  const slot: Opening = { world, worker, ready, report,
    detach() {
      clearTimeout(timer);
      signal.removeEventListener('abort', slot.close);
      if (opening === slot) opening = undefined;
    },
    close() {
      if (opening !== slot) return;
      slot.detach(); worker.close();
    },
  };
  const timer = setTimeout(slot.close, 5000);
  opening = slot;
  worker.onmessage = ({ data }) => { if (data.type === 'prepared') report(data.saved); };
  worker.onerror = slot.close;
  signal.addEventListener('abort', slot.close, { once: true });
  try { worker.postMessage({ type: 'prepare', world }); }
  catch { slot.close(); }
  return slot.close;
}

/** Only the compact text dictionary crosses the worker boundary. Repeated
 * queries while panning reuse positions in the current POI array. */
export class WorldSearch {
  private worker: SearchSlot;
  private table = new POITextTable();
  private ready?: () => void;
  private query?: string;
  private matches?: Uint32Array;
  readonly preparing?: Promise<Prepared | undefined>;
  private closed = false;
  constructor(private refresh: () => void, failed: () => void, private world?: string, previous?: WorldSearch) {
    const slot = opening?.world === world ? opening : undefined;
    slot?.detach();
    // A new seed has no dictionary read to adopt. Reuse the current thread
    // for its fresh index, still isolated in a separate owner slot.
    this.worker = slot?.worker ?? (world && previous && previous.worker === active
      ? previous.worker.open() : startSearchThread());
    if (world) active = this.worker;
    this.preparing = slot?.ready;
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'error') failed();
      else if (data.type === 'prepared') slot?.report(data.saved);
      else if (data.type === 'ready') {
        performance.mark?.('noitamap.search.ready', { detail: { buildMs: data.buildMs } });
        this.ready?.();
      } else if (data.type === 'result' && data.query === this.query) {
        this.matches = data.slots;
        this.refresh();
      }
    };
    this.worker.onerror = failed;
  }
  add(row: { id: string; searchText: string }): void { this.table.add(row); }
  repeat(id: string, source: number, unique: boolean) { return this.table.repeat(id, source, unique); }
  repeatRun(sources: readonly number[], start: number, end: number) { return this.table.repeatRun(sources, start, end); }
  restore(saved: Prepared | undefined, receipt: TextReceipt | undefined, count: number) {
    if (!receipt || !saved || saved.count !== count || !sameSearchText(saved, receipt)) return false;
    performance.mark?.('noitamap.search.restored');
    performance.mark?.('noitamap.search.ready', { detail: { buildMs: saved.buildMs } });
    return true;
  }
  finish(ready: () => void, receipt?: Promise<TextReceipt | undefined>): void {
    this.ready = ready;
    const table = this.table.finish();
    this.worker.postMessage({ type: 'build', table, keep: !!receipt }, [table.groups.buffer]);
    void receipt?.then(result => {
      if (!this.closed) this.worker.postMessage({ type: 'save', world: this.world, receipt: result });
    });
  }
  get pending(): boolean { return this.query !== undefined && this.matches === undefined; }
  search(terms: string[]): Uint32Array | undefined {
    const query = JSON.stringify(terms);
    if (query !== this.query) {
      this.query = query;
      this.matches = undefined;
      this.worker.postMessage({ type: 'query', query, terms });
    }
    return this.matches;
  }
  dispose(): void {
    this.closed = true;
    this.worker.onmessage = this.worker.onerror = null;
    this.worker.close();
  }
}
