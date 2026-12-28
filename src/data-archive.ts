/** Original game files indexed into immutable byte bundles at build time.
 * Compatibility accessor names stay in place; no ZIP parsing runs here. */
import { isCardAsset, isRenderAsset } from './data_sources/render-archive.mjs';
import { assetManifests, openingAssets } from "virtual:noitamap-asset-pages";
import { ImmutableTelescopeAssets } from "./telescope/immutable-assets";

export interface AssetPage {
  file: string; revision: string; bytes: number;
  gzip?: AssetPage;
  indexed?: { width: number; height: number; colors: number; page: AssetPage };
}
interface AssetIndex {
  version: 1;
  pages: AssetPage[];
  entries: Record<string, [page: number, offset: number, length: number]>;
}
interface EntryOutputs { string: string; arraybuffer: ArrayBuffer; blob: Blob; uint8array: Uint8Array }

// Keep compressed PNG/file bytes bounded separately from decoded scene images.
const assets = new ImmutableTelescopeAssets(8 * 1024 * 1024);
const catalogs = new Map<string, Promise<AssetCatalog>>();
let reportedMain = false;
const workerScope = (globalThis as typeof globalThis & {
  WorkerGlobalScope?: new () => object;
}).WorkerGlobalScope;
const workerRealm = typeof workerScope === 'function' && globalThis instanceof workerScope;
function getBaseUrl(): string {
  // Worker module URLs can live under /assets/. Always resolve their game
  // inputs at the application root, even inside an embedded host.
  if (!workerRealm && typeof document !== 'undefined' && document.baseURI)
    return new URL('./', document.baseURI).href;
  return new URL(import.meta.env.BASE_URL || '/', globalThis.location.href).href;
}
function validPage(page: AssetPage): boolean {
  return !!page && typeof page.file === 'string' && typeof page.revision === 'string' && /^[a-f0-9]{64}$/.test(page.revision)
    && page.file === `game-assets/assets-${page.revision}.${page.file?.endsWith('.json') ? 'json' : 'bin'}`
    && Number.isSafeInteger(page.bytes) && page.bytes >= 0;
}
async function readPage(page: AssetPage, base: string, priority: RequestPriority = 'auto'): Promise<ArrayBuffer> {
  if (!validPage(page)) throw new Error('Invalid game asset descriptor');
  const download = (file: string, signal: AbortSignal) =>
    fetch(new URL(file, base).href, { cache: 'force-cache', priority, signal });
  const verify = async (bytes: ArrayBuffer, status: number) => {
    if (status < 200 || status >= 300) throw new Error(`Game asset unavailable: ${page.file} (HTTP ${status})`);
    if (bytes.byteLength !== page.bytes) throw new Error(`Truncated game asset: ${page.file}`);
    if (globalThis.crypto?.subtle) {
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      if (digest !== page.revision) throw new Error(`Game asset content mismatch: ${page.file}`);
    }
  };
  // Both paths share the original page's in-flight request, digest and cache.
  const packed = page.gzip;
  if (packed && page.bytes <= 512 * 1024 && packed.bytes > 0 && packed.bytes < page.bytes &&
      validPage(packed) && typeof DecompressionStream === 'function') {
    try {
      return await assets.fetchPage(page.file, page.revision, async (signal, monitor) => {
        const response = monitor(await download(packed.file, signal));
        if (!response.ok) throw Error('Compressed game asset unavailable');
        const blob = await response.blob();
        if (blob.size !== packed.bytes) throw Error('Invalid compressed game asset size');
        return new Response(await inflatePage(blob, page.bytes));
      }, verify);
    } catch { /* A missing or damaged compressed copy must not block the original. */ }
  }
  return assets.fetchPage(page.file, page.revision, signal => download(page.file, signal), verify);
}

/** Inflate into an exact, caller-bounded allocation. Reject extra output. */
export async function inflatePage(compressed: Blob, size: number) {
  const reader = compressed.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const bytes = new Uint8Array(size);
  let at = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.length > size - at) {
      await reader.cancel();
      throw Error('Unexpected asset page size');
    }
    bytes.set(value, at);
    at += value.length;
  }
  if (at !== size) throw Error('Incomplete asset page');
  return bytes.buffer;
}

class AssetEntry {
  readonly dir = false;
  constructor(readonly name: string, private page: AssetPage, private offset: number,
    private length: number, private base: string) {}
  async indexedPixels() {
    const packed = this.page.indexed;
    if (!packed || this.offset || this.length !== this.page.bytes || typeof DecompressionStream !== 'function') return;
    const { width, height, colors, page } = packed;
    if (width !== 512 || height !== 256 || !Number.isInteger(colors) || colors < 1 || colors > 256) return;
    try {
      const data = await inflatePage(new Blob([await readPage(page, this.base)]), colors * 4 + width * height);
      const palette = new Uint32Array(data, 0, colors), indices = new Uint8Array(data, colors * 4);
      const pixels = new Uint32Array(indices.length);
      for (let i = 0; i < pixels.length; i++) {
        if (indices[i] >= colors) return;
        pixels[i] = palette[indices[i]];
      }
      return { width, height, data: new Uint8ClampedArray(pixels.buffer) };
    } catch { /* Fall back to the original PNG on an unavailable or damaged page. */ }
  }
  async async<T extends keyof EntryOutputs>(type: T): Promise<EntryOutputs[T]> {
    const bytes = await readPage(this.page, this.base);
    const mime = this.name.endsWith('.png') ? 'image/png'
      : this.name.endsWith('.webp') ? 'image/webp'
      : this.name.endsWith('.json') ? 'application/json' : 'application/octet-stream';
    const range = new Uint8Array(bytes, this.offset, this.length);
    switch (type) {
      // Blob copies only this file. A small sprite URL cannot pin a 2 MiB page.
      case 'blob': return new Blob([range], { type: mime }) as EntryOutputs[T];
      // JSZip preserved UTF-8 BOMs; Blob.text() strips them.
      case 'string': return new TextDecoder('utf-8', { ignoreBOM: true }).decode(range) as EntryOutputs[T];
      case 'arraybuffer': return range.slice().buffer as EntryOutputs[T];
      case 'uint8array': return range.slice() as EntryOutputs[T];
      default: throw new Error(`Unsupported asset output: ${type}`);
    }
  }
}

export class AssetCatalog {
  readonly files: Record<string, AssetEntry> = Object.create(null);
  constructor(index: AssetIndex, base = getBaseUrl()) {
    if (!index || index.version !== 1 || !Array.isArray(index.pages)
      || !index.pages.every(validPage) || !index.entries || typeof index.entries !== 'object' || Array.isArray(index.entries))
      throw new Error('Unsupported game asset index');
    // The main catalog contains over 14,000 files. Avoid building a second
    // array of [path, value] pairs while reading or walking the index.
    for (const path of Object.keys(index.entries)) {
      const range = index.entries[path];
      if (!Array.isArray(range) || range.length !== 3) throw new Error(`Invalid game asset range: ${path}`);
      const [pageId, offset, length] = range, page = index.pages[pageId];
      if (!Number.isSafeInteger(pageId) || !page || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
        || offset < 0 || length < 0 || offset + length > page.bytes)
        throw new Error(`Invalid game asset range: ${path}`);
      this.files[path] = new AssetEntry(path, page, offset, length, base);
    }
  }
  file(path: string): AssetEntry | null { return this.files[path] ?? null; }
  forEach(callback: (path: string, entry: AssetEntry) => void): void {
    for (const path of Object.keys(this.files)) callback(path, this.files[path]);
  }
}

function loadCatalog(key: string, base: string, paths?: string | readonly string[]): Promise<AssetCatalog> {
  const descriptor = assetManifests[key];
  const subset = key === 'render' || key === 'cards';
  if (subset && (!descriptor || catalogs.has(`${base}/main/${assetManifests.main?.revision}`)))
    return loadCatalog('main', base);
  if (!descriptor) return Promise.reject(new Error(`Unknown game asset group: ${key}`));
  const onlyPath = typeof paths === 'string' ? paths : undefined;
  const inline = key === 'biome_backgrounds' ? openingAssets.backgrounds :
    key === 'main' && onlyPath && (Object.hasOwn(openingAssets.main.entries, onlyPath) ||
      openingAssets.missing.includes(onlyPath)) ? openingAssets.main : undefined;
  // Never narrow an unrestricted lookup or an alias family containing
  // paths outside the rendering directory.
  if (key === 'main' && !inline && paths?.length) {
    const names = typeof paths === 'string' ? [paths] : paths;
    if (names.every(isRenderAsset)) return loadCatalog('render', base);
    if (names.every(isCardAsset)) return loadCatalog('cards', base);
  }
  const identity = `${base}/${key}/${descriptor.revision}${inline ? '/opening' : ''}`;
  let pending = catalogs.get(identity);
  if (!pending) {
    pending = inline ? Promise.resolve(new AssetCatalog(inline, base))
      : readPage(descriptor, base)
        .then(bytes => new AssetCatalog(JSON.parse(new TextDecoder().decode(bytes)), base))
        .catch(error => {
          catalogs.delete(identity);
          // The full index includes every subset entry with the same offsets.
          if (subset) return loadCatalog('main', base);
          throw error;
        });
    catalogs.set(identity, pending);
  }
  return pending;
}

/** Supplying the complete list of possible paths permits a narrower index.
 * Unrestricted lookups and enumeration keep the original full catalog. */
export async function getZip(key = 'main', silent = false, paths?: string | readonly string[]): Promise<AssetCatalog | null> {
  try {
    const catalog = await loadCatalog(key, getBaseUrl(), paths);
    if ((key === 'main' || key === 'render') && !reportedMain && !silent && !workerRealm && typeof document !== 'undefined' && document.baseURI
      && typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
      reportedMain = true;
      window.dispatchEvent(new CustomEvent('dataZipProgress', { detail: { loaded: 1, total: 1, percentage: 100 } }));
    }
    return catalog;
  } catch (error) {
    console.error(`[DataArchive] Cannot load ${key} assets:`, error);
    return null;
  }
}

/** Start a foreground page while its consumer loads. The normal file reader
 * joins the verified request and still owns retries and fallback. */
export function primeAssetPage(page: AssetPage): void {
  void readPage(page, getBaseUrl()).catch(() => {});
}

/** Fetch exactly the page a foreground generation would use, including its
 * length and digest checks. A verified disk write is the download checkpoint. */
export async function warmAssetPage(page: AssetPage, base: string): Promise<void> {
  if (await assets.isStored(page.file, page.revision)) return;
  await readPage(page, base, 'low');
  await assets.flushWrites();
  if (!await assets.isStored(page.file, page.revision)) throw Error('Cannot save game asset');
}
/** Only renderers enumerating biome_impl or reading known terrain files
 * opt into the smaller index. General readers keep the complete archive. */
export async function getDataZip(scope: 'main' | 'render' = 'main'): Promise<AssetCatalog | null> { return getZip(scope); }

/**
 * Read a text file from the game asset index.
 */
export async function readText(path: string, zipKey: string = "main", silent: boolean = false): Promise<string | null> {
  const z = await getZip(zipKey, silent, path);
  if (!z) return null;
  const file = z.file(path);
  if (!file) {
    console.warn(`[DataArchive] Missing: ${path} in ${zipKey}`);
    return null;
  }
  try {
    return await file.async("string");
  } catch (e) {
    console.error(`[DataArchive] Corrupted text file ${path}:`, e);
    return null;
  }
}

/**
 * Read a binary file from the game asset index as a Blob.
 */
export async function readBlob(
  path: string,
  mimeType?: string,
  zipKey: string = "main",
  silent: boolean = false,
): Promise<Blob | null> {
  const z = await getZip(zipKey, silent, path);
  if (!z) return null;
  const file = z.file(path);
  if (!file) {
    // Silent fail for multi-zip searching
    return null;
  }
  try {
    const buf = await file.async("arraybuffer");
    return new Blob([buf], mimeType ? { type: mimeType } : undefined);
  } catch (e) {
    console.error(`[DataArchive] Corrupted binary file ${path}:`, e);
    return null;
  }
}

/**
 * Read an image from the game asset index as an ImageBitmap.
 */
export async function readImage(
  path: string,
  zipKey: string = "main",
  silent: boolean = false,
): Promise<ImageBitmap | null> {
  const blob = await readBlob(path, "image/png", zipKey, silent);
  if (!blob) return null;
  return createImageBitmap(blob);
}

/**
 * Read a PNG from the game asset index and return it as ImageData.
 */
export async function readImageData(path: string, zipKey: string = "main"): Promise<ImageData | null> {
  const blob = await readBlob(path, "image/png", zipKey);
  if (!blob) return null;
  const bitmap = await createImageBitmap(blob);
  let canvas: any;
  if (typeof document !== "undefined") {
    canvas = document.createElement("canvas");
  } else {
    canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  }
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/**
 * Read a PNG from the game asset index and return it as an OffscreenCanvas (worker safe) or HTMLCanvasElement.
 */
export async function readCanvas(path: string, zipKey: string = "main"): Promise<HTMLCanvasElement | OffscreenCanvas | null> {
  const blob = await readBlob(path, "image/png", zipKey);
  if (!blob) return null;
  const bitmap = await createImageBitmap(blob);
  
  let canvas: any;
  if (typeof document !== "undefined") {
    canvas = document.createElement("canvas");
  } else {
    canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  }
  
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return canvas;
}

/**
 * List all entries in the game asset index matching a prefix.
 */
export async function listEntries(prefix: string, zipKey: string = "main"): Promise<string[]> {
  const z = await getZip(zipKey);
  if (!z) return [];
  const entries: string[] = [];
  z.forEach((relativePath) => {
    if (relativePath.startsWith(prefix)) {
      entries.push(relativePath);
    }
  });
  return entries;
}
