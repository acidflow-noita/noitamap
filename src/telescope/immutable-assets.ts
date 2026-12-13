import { readMapAsset, type AssetRequest } from '../asset-transfer';

interface Asset {
  body: Blob | ArrayBuffer;
  size: number;
  status: number;
  statusText: string;
  headers: Headers;
}

type PageValidator = (bytes: ArrayBuffer, status: number) => Promise<void>;
type Validation = ((response: Response) => Promise<void>) | { page: PageValidator };

const CACHE = "noitamap-telescope-assets-v1";
const REVISION = "X-Noitamap-Asset-Revision";

function cacheRequest(key: string) {
  return new Request(new URL('/__noitamap_shared_assets__/' + encodeURIComponent(key),
    globalThis.location?.href ?? 'http://localhost/'));
}

/** Dev URLs are stable filenames. Carry the content revision through the HTTP
 * cache too, while leaving inline assets' encoded payloads unchanged. */
export function revisionedAssetUrl(url: string, revision: string): string {
  if (/^(data|blob):/.test(url)) return url;
  const hash = url.indexOf("#");
  const path = hash < 0 ? url : url.slice(0, hash);
  return `${path}${path.includes("?") ? "&" : "?"}noitamap_revision=${encodeURIComponent(revision)}${hash < 0 ? "" : url.slice(hash)}`;
}

/** Small immutable inputs shared by every seed. Store compressed scene packs
 * and original atlas bytes, never expanded scenes or an extra decoded atlas.
 * Stable logical keys replace old deployments; the content revision must
 * match before a stored response can be reused. */
export class ImmutableTelescopeAssets {
  private cache?: Promise<Cache>;
  private disabled = false;
  private memory = new Map<string, Asset>();
  private pending = new Map<string, Promise<Asset>>();
  private writes = new Set<Promise<void>>();
  private bytes = 0;
  constructor(
    private readonly maxBytes = 8 * 1024 * 1024,
    private readonly waitMs = 1500,
  ) {}

  /** A temporary preparation worker must let its optional cache writes settle
   * before exiting. Foreground asset reads never need to wait for these writes. */
  async flushWrites(): Promise<void> {
    await Promise.all([...this.writes]);
  }

  /** The idle downloader checks the same receipt as demand reads. A missing
   * storage API or a failed write stops speculation instead of downloading
   * the entire catalogue again on every visit. */
  async isStored(key: string, revision: string): Promise<boolean> {
    if (this.disabled || typeof caches === 'undefined') throw Error('Asset storage unavailable');
    this.cache ??= caches.open(CACHE);
    const cache = await this.optional(this.cache);
    const stored = await this.optional(cache.match(cacheRequest(key)));
    return stored?.ok === true && stored.headers.get(REVISION) === revision;
  }

  async fetch(
    key: string,
    revision: string,
    download: AssetRequest,
    signal?: AbortSignal | null,
    validate?: (response: Response) => Promise<void>,
  ): Promise<Response> {
    return this.response(await this.getAsset(key, revision, download, signal, validate));
  }

  /** Skip the second Response conversion for binary consumers. Give each
   * caller a private buffer so a worker transfer cannot detach cached bytes. */
  async fetchBytes(key: string, revision: string, download: AssetRequest, signal?: AbortSignal | null) {
    const bytes = await this.fetchPage(key, revision, download, async (_bytes, status) => {
      if (status < 200 || status >= 300) throw Error(`Asset unavailable: ${key} (HTTP ${status})`);
    }, signal);
    return bytes.slice(0);
  }

  /** A Blob is immutable, so all decoders can safely share the cached image. */
  async fetchBlob(key: string, revision: string, download: AssetRequest, signal?: AbortSignal | null) {
    const { body, status } = await this.getAsset(key, revision, download, signal);
    if (status < 200 || status >= 300) throw Error(`Asset unavailable: ${key} (HTTP ${status})`);
    return 'byteLength' in body ? new Blob([body]) : body;
  }

  /** Borrow one verified archive page. Callers must copy any byte ranges
   * handed to consumers that might mutate or transfer their buffers. */
  async fetchPage(
    key: string,
    revision: string,
    download: AssetRequest,
    validate: PageValidator,
    signal?: AbortSignal | null,
  ): Promise<ArrayBuffer> {
    const { body } = await this.getAsset(key, revision, download, signal, { page: validate });
    if (!('byteLength' in body)) throw new Error('Expected archive bytes');
    return body;
  }

  private async getAsset(
    key: string,
    revision: string,
    download: AssetRequest,
    signal?: AbortSignal | null,
    validate?: Validation,
  ): Promise<Asset> {
    signal?.throwIfAborted();
    if (!revision) throw new Error("Immutable asset revision is required");
    const identity = (typeof validate === 'object' ? 'page/' : 'response/') + revision + '/' + key;
    let ready = this.memory.get(identity);
    if (ready) {
      this.memory.delete(identity);
      this.memory.set(identity, ready);
    }
    let pending = this.pending.get(identity);
    if (!ready && !pending) {
      pending = this.load(key, revision, download, validate)
        .then((asset) => {
          if (
            asset.status >= 200 &&
            asset.status < 300 &&
            asset.size <= this.maxBytes
          ) {
            this.memory.set(identity, asset);
            this.bytes += asset.size;
            while (this.bytes > this.maxBytes || this.memory.size > 16) {
              const oldest = this.memory.keys().next().value!;
              this.bytes -= this.memory.get(oldest)!.size;
              this.memory.delete(oldest);
            }
          }
          return asset;
        })
        .finally(() => this.pending.delete(identity));
      this.pending.set(identity, pending);
    }
    ready ??= await this.withSignal(pending!, signal);
    signal?.throwIfAborted();
    return ready;
  }

  private response(asset: Asset, revision?: string) {
    const headers = new Headers(asset.headers);
    if (revision) headers.set(REVISION, revision);
    return new Response(
      [204, 205, 304].includes(asset.status) ? null : asset.body,
      {
        status: asset.status,
        statusText: asset.statusText,
        headers,
      },
    );
  }
  private async asset(response: Response, validate?: Validation): Promise<Asset> {
    // Catalogs and file ranges consume bytes directly. Preserve Blob-backed
    // responses for callers that stream or decode whole assets.
    const body = typeof validate === 'object' ? await response.arrayBuffer() : await response.blob();
    const size = 'byteLength' in body ? body.byteLength : body.size;
    const headers = new Headers(response.headers);
    // fetch may have transparently decompressed the wire response already.
    headers.delete("Content-Encoding");
    headers.set("Content-Length", String(size));
    return {
      body,
      size,
      headers,
      status: response.status,
      statusText: response.statusText,
    };
  }
  private verify(asset: Asset, validate: Validation) {
    if (typeof validate === 'function') return validate(this.response(asset));
    if (!('byteLength' in asset.body)) throw new Error('Expected archive bytes');
    return validate.page(asset.body, asset.status);
  }
  private async optional<T>(operation: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Optional asset cache timed out")),
            this.waitMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  private async load(
    key: string,
    revision: string,
    download: AssetRequest,
    validate?: Validation,
  ): Promise<Asset> {
    // This URL is only a CacheStorage key; it is never fetched.
    const request = cacheRequest(key);
    let cache: Cache | undefined;
    if (!this.disabled) {
      try {
        // The global getter itself can throw in a storage-restricted frame.
        this.cache ??= caches.open(CACHE);
        cache = await this.optional(this.cache);
        const stored = await this.optional(cache.match(request));
        if (stored?.ok && stored.headers.get(REVISION) === revision) {
          // A matching header alone cannot detect damaged cached bytes. The
          // game-asset loader verifies each page before it enters RAM reuse.
          const asset = await this.optional(this.asset(stored, validate));
          try {
            if (validate) await this.optional(this.verify(asset, validate));
            return asset;
          } catch { /* Fetch a fresh copy of the damaged page. */ }
        }
      } catch {
        this.disabled = true;
      }
    }
    const asset = await readMapAsset(download, response => {
      if (response.headers.get("Content-Type")?.includes("text/html"))
        throw new Error(`Immutable Telescope asset returned HTML: ${key}`);
      return this.asset(response, validate);
    });
    if (validate) await this.verify(asset, validate);
    if (cache && !this.disabled && asset.status >= 200 && asset.status < 300) {
      // Usable downloaded bytes do not wait for optional quota/storage writes.
      try {
        const write = this.optional(
          cache.put(request, this.response(asset, revision)),
        ).catch(() => {
          this.disabled = true;
        });
        this.writes.add(write);
        void write.finally(() => this.writes.delete(write));
      } catch {
        this.disabled = true;
      }
    }
    return asset;
  }
  private withSignal<T>(
    pending: Promise<T>,
    signal?: AbortSignal | null,
  ): Promise<T> {
    if (!signal) return pending;
    if (signal.aborted)
      return Promise.reject(
        signal.reason ?? new DOMException("Aborted", "AbortError"),
      );
    return new Promise((resolve, reject) => {
      const abort = () =>
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      pending
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }
}

export const immutableTelescopeAssets = new ImmutableTelescopeAssets();
