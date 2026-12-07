import WorldSearchWorker from "./world-search-worker?worker";

type Row = { id: string; searchText: string };

/** The query path keeps the full index on the worker that restored or built it.
 * Panning with the same query reuses its IDs and only reranks by camera distance. */
export class WorldSearch {
  private worker = new WorldSearchWorker();
  private rows: Row[] = [];
  private ready?: () => void;
  private query?: string;
  private matches?: string[];
  constructor(private world: string, private refresh: () => void, failed: () => void) {
    this.worker.onmessage = ({ data }) => {
      if (data.type === "error") failed();
      else if (data.type === "ready") {
        if (data.restored) performance.mark?.("noitamap.world.restore.search");
        this.ready?.();
      }
      else if (data.type === "result" && data.query === this.query) {
        this.matches = data.ids;
        this.refresh();
      }
    };
    this.worker.onerror = this.worker.onmessageerror = failed;
  }
  add(row: Row): void { this.rows.push(row); }
  flush(): void {
    if (this.rows.length) this.worker.postMessage({ type: "rows", rows: this.rows });
    this.rows = [];
  }
  finish(ready: () => void): void {
    this.flush();
    this.ready = ready;
    this.worker.postMessage({ type: "finish", world: this.world });
  }
  search(terms: string[]): string[] | undefined {
    const query = JSON.stringify(terms);
    if (query !== this.query) {
      this.query = query;
      this.matches = undefined;
      this.worker.postMessage({ type: "query", query, terms });
    }
    return this.matches;
  }
  dispose(): void { this.worker.terminate(); }
}
