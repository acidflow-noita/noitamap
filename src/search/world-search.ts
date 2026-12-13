import { sameSearchText, type TextReceipt } from './world-text-cache';
import WorldSearchWorker from './world-search-worker?worker';
import { POITextTable } from './poi-text-index';

type Prepared = TextReceipt & { count: number; buildMs: number };
type Opening = {
  world: string;
  worker: Worker;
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
  let worker: Worker;
  try { worker = new WorldSearchWorker(); } catch { return; }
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
      slot.detach(); worker.terminate();
    },
  };
  const timer = setTimeout(slot.close, 5000);
  opening = slot;
  worker.onmessage = ({ data }) => { if (data.type === 'prepared') report(data.saved); };
  worker.onerror = worker.onmessageerror = slot.close;
  signal.addEventListener('abort', slot.close, { once: true });
  try { worker.postMessage({ type: 'prepare', world }); }
  catch { slot.close(); }
  return slot.close;
}

/** Only the compact text dictionary crosses the worker boundary. Repeated
 * queries while panning reuse positions in the current POI array. */
export class WorldSearch {
  private worker: Worker;
  private table = new POITextTable();
  private ready?: () => void;
  private query?: string;
  private matches?: Uint32Array;
  readonly preparing?: Promise<Prepared | undefined>;
  private closed = false;
  constructor(private refresh: () => void, failed: () => void, private world?: string) {
    const slot = opening?.world === world ? opening : undefined;
    slot?.detach();
    this.worker = slot?.worker ?? new WorldSearchWorker();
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
    this.worker.onerror = this.worker.onmessageerror = failed;
  }
  add(row: { id: string; searchText: string }): void { this.table.add(row); }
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
    this.worker.onmessage = this.worker.onerror = this.worker.onmessageerror = null;
    this.worker.terminate();
  }
}
