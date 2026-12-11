import WorldSearchWorker from './world-search-worker?worker';
import { POITextTable } from './poi-text-index';

/** Only the compact text dictionary crosses the worker boundary. Repeated
 * queries while panning reuse matching IDs and rerank them by distance. */
export class WorldSearch {
  private worker = new WorldSearchWorker();
  private table = new POITextTable();
  private ready?: () => void;
  private query?: string;
  private matches?: string[];
  constructor(private refresh: () => void, failed: () => void) {
    this.worker.onmessage = ({ data }) => {
      if (data.type === 'error') failed();
      else if (data.type === 'ready') {
        performance.mark?.('noitamap.search.ready', { detail: { buildMs: data.buildMs } });
        this.ready?.();
      } else if (data.type === 'result' && data.query === this.query) {
        this.matches = Array.from(data.slots as Uint32Array, slot => this.table.ids[slot]);
        this.refresh();
      }
    };
    this.worker.onerror = this.worker.onmessageerror = failed;
  }
  add(row: { id: string; searchText: string }): void { this.table.add(row); }
  finish(ready: () => void): void {
    this.ready = ready;
    const table = this.table.finish();
    this.worker.postMessage({ type: 'build', table }, [table.groups.buffer]);
  }
  search(terms: string[]): string[] | undefined {
    const query = JSON.stringify(terms);
    if (query !== this.query) {
      this.query = query;
      this.matches = undefined;
      this.worker.postMessage({ type: 'query', query, terms });
    }
    return this.matches;
  }
  dispose(): void { this.worker.terminate(); }
}
