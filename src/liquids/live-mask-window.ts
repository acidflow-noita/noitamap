import { OPENING_MATERIAL_BLOCKS } from '../telescope/liquid-material-query';
import { WORLD_HEIGHT, WORLD_TOP } from '../telescope/terrain-metadata';
import { createLiveLiquidSource, type LiveLiquidInput } from './live-source';
import type { MaskBounds } from './mask-index';
import { liquidBoundsContain } from './geometry';
import type { PreviewFrame } from './simulation/settle';
import type { OpeningMaterials, SavedWindow } from './opening-cache';
import { MAX_OPENING_BLOCKS, packOpeningBlocks, unpackOpeningBlocks } from './opening-blocks';

const BLOCK = 256;
const CACHE_LIMIT = MAX_OPENING_BLOCKS; // At most 4 MiB of unmasked pixels per active generation.
type Source = Awaited<ReturnType<typeof createLiveLiquidSource>>;
type Raster = Uint8Array | Uint16Array;
type Region = { bounds: MaskBounds; coverage: MaskBounds };
const SAVED_BYTES = 4 * 1024 * 1024;
const windowKey = (b: MaskBounds, centerOnly: boolean) => [b.x, b.y, b.width, b.height, centerOnly].join(',');

// Occupancy is binary and the window uses complete 16x16 pages. Keeping a
// byte per pixel evicts the last 4K view as soon as its neighbor is solved.
// Pack four 0/255 bytes at a time, preserving the byte order on readback.
const expandWet = Uint32Array.from({ length: 16 }, (_, i) =>
  (i & 1 ? 255 : 0) | (i & 2 ? 0xff00 : 0) | (i & 4 ? 0xff0000 : 0) | (i & 8 ? 0xff000000 : 0));

function packWet(pixels: Uint8Array) {
  const words = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.length / 4);
  const bits = new Uint8Array(pixels.length / 8);
  const mask = (word: number) => Math.imul(word & 0x01010101, 0x01020408) >>> 24;
  for (let i = 0; i < bits.length; i++) bits[i] = mask(words[i * 2]) | mask(words[i * 2 + 1]) << 4;
  return bits;
}

function unpackWet(bits: Uint8Array) {
  const words = new Uint32Array(bits.length * 2);
  for (let i = 0; i < bits.length; i++) {
    words[i * 2] = expandWet[bits[i] & 15];
    words[i * 2 + 1] = expandWet[bits[i] >> 4];
  }
  return new Uint8Array(words.buffer);
}

// A cropped edge can turn into a false floor or cut a deposit in half.
// Preserve up to 96 extra cells from the blocks already being read. Only
// the worker sees this margin. Never add a block, cache page or texture row.
function supportWindow(bounds: MaskBounds) {
  const { x, y, width, height } = bounds;
  if (!(x % BLOCK || y % BLOCK || width % BLOCK || height % BLOCK)) return bounds;
  for (const pad of [96, 64, 32]) {
    const left = Math.max(Math.floor(x / BLOCK) * BLOCK, x - pad);
    const top = Math.max(Math.floor(y / BLOCK) * BLOCK, y - pad);
    const right = Math.min(Math.ceil((x + width) / BLOCK) * BLOCK, x + width + pad);
    const bottom = Math.min(Math.ceil((y + height) / BLOCK) * BLOCK, y + height + pad);
    // Packed cell indices include a one-cell sentinel on each side.
    if ((right - left + 2) * (bottom - top + 2) <= 0x400000)
      return { x: left, y: top, width: right - left, height: bottom - top };
  }
  return bounds;
}

function copyBlock(target: Raster, block: Raster, bounds: MaskBounds, x: number, y: number) {
  const dx = x - bounds.x, dy = y - bounds.y;
  const left = Math.max(0, -dx), right = Math.min(BLOCK, bounds.width - dx);
  const top = Math.max(0, -dy), bottom = Math.min(BLOCK, bounds.height - dy);
  let at = (dy + top) * bounds.width + dx + left;
  for (let row = top; row < bottom; row++, at += bounds.width)
    target.set(block.subarray(row * BLOCK + left, row * BLOCK + right), at);
}

/** Lazily owned by one generated overlay. Keep dry entries too, so neither
 * empty rock nor a clipped static area needs another GPU read on a short pan.
 * Marker cutouts are applied only after assembly, never baked into this cache. */
export class LiveMaskWindow {
  private tiles = new Map<string, Uint8Array | null>();
  // Only a renderer accepting edits retains native codes. Dry blocks can contain
  // powders, so they share the same LRU eviction as wet blocks (8 MiB max).
  private codes?: Map<string, Uint16Array>;
  private replay?: { bounds: MaskBounds; runs: Uint16Array };
  // Keep pages and the uncut wet mask together for this generation. Raw tiles alone would still
  // require running gravity again on every return to a recent camera.
  private saved = new Map<string, Region & { frame: SavedWindow; centerOnly: boolean }>();
  private savedBytes = 0;
  private cacheHits = 0;
  private previewEdits = 0;
  settled = false;
  private previewBounds?: MaskBounds;
  get hasPreview() { return !!this.previewBounds; }
  private pending?: Promise<Source>;
  private source?: Source;
  private disposed = false;
  constructor(private input: LiveLiquidInput) {}

  // Prefer the exact solve. Otherwise a nearby return can use the last
  // region that covered this whole view, just like an uninterrupted pan.
  // The padding around coverage is support for gravity, never a cache hit.
  restoreFor(view: MaskBounds, requested: Region): Region | undefined {
    const centerOnly = !liquidBoundsContain(requested.bounds, view);
    if (this.saved.has(windowKey(requested.bounds, centerOnly))) return requested;
    if (centerOnly) return;
    let hit: Region | undefined;
    for (const entry of this.saved.values())
      if (!entry.centerOnly && liquidBoundsContain(entry.coverage, view)) hit = entry;
    return hit;
  }

  clipCaptured(bounds: MaskBounds, pixels: Uint8Array) {
    this.source?.clipCaptured(bounds, pixels);
  }

  private remember(bounds: MaskBounds, coverage: MaskBounds, frame: PreviewFrame, pixels: Uint8Array | null, centerOnly: boolean) {
    const bytes = frame.pages.byteLength + (pixels?.byteLength ?? 0) / 8;
    if (bytes > SAVED_BYTES) return;
    const key = windowKey(bounds, centerOnly);
    this.savedBytes -= this.saved.get(key)?.frame.bytes ?? 0;
    this.saved.delete(key);
    while (this.savedBytes + bytes > SAVED_BYTES || this.saved.size >= 4) {
      // Prefer keeping costly edits over an unchanged patch.
      const empty = [...this.saved].find(([, entry]) => !entry.frame.pages.length);
      if (!empty && !frame.pages.length) return;
      const oldest = empty?.[0] ?? this.saved.keys().next().value!;
      this.savedBytes -= this.saved.get(oldest)!.frame.bytes;
      this.saved.delete(oldest);
    }
    const entry = { pages: frame.pages, edits: frame.edits.length, wetBits: pixels && packWet(pixels), bytes };
    this.saved.set(key, { bounds, coverage, frame: entry, centerOnly });
    this.savedBytes += bytes;
    return entry;
  }

  async clearPreview(signal: AbortSignal) {
    const bounds = this.previewBounds;
    if (!bounds || !this.input.preview || this.disposed || signal.aborted) return;
    const cleared = await this.input.preview(bounds, new Uint16Array(), signal).catch(() => false);
    if (cleared && this.previewBounds === bounds) {
      this.previewBounds = undefined;
      this.previewEdits = 0;
    }
  }

  async read(bounds: MaskBounds, signal: AbortSignal,
    settle: (cells: Uint16Array, support: MaskBounds) => Promise<PreviewFrame | undefined>, opening = false,
    initial?: ReturnType<OpeningMaterials>, coverage = bounds, activate?: Promise<void>,
    captured?: Promise<Uint8Array> | null, centerOnly = false): Promise<Uint8Array | null | undefined> {
    this.settled = false;
    const check = () => {
      signal.throwIfAborted();
      if (this.disposed || this.input.current?.() === false) throw new DOMException('Retired liquid view', 'AbortError');
    };
    check();
    const source = this.source ?? await (this.pending ??= createLiveLiquidSource(this.input));
    check();
    this.source = source;
    if (!source) { this.pending = undefined; return undefined; }
    const { bounds: domain } = this.input;
    const { preview } = source;
    if (preview) {
      this.codes ??= new Map();
      // The first read owns an empty LRU. On an upload failure the
      // ordinary path below rebuilds both pages and mask from live data.
      if (opening && initial?.ready && !this.saved.size) {
        this.saved.set(windowKey(bounds, centerOnly), { bounds, coverage, frame: initial.ready, centerOnly });
        this.savedBytes = initial.ready.bytes;
      }
      const key = windowKey(bounds, centerOnly), entry = this.saved.get(key);
      if (entry) {
        if (captured) { await captured; check(); }
        if (activate) { await activate; check(); }
        const cached = entry.frame;
        // A GPU upload can fail on context loss. Only expose its matching
        // wet mask once the original material pages are active again.
        if (cached.pages.length) this.previewBounds = bounds;
        const applied = await preview(bounds, cached.pages, signal).catch(error => {
          if ((error as Error)?.name === 'AbortError') throw error;
          return false;
        });
        check();
        this.saved.delete(key);
        if (applied) {
          if (!cached.pages.length) this.previewBounds = undefined;
          if (initial?.ready === cached) this.replay = { bounds, runs: initial.ready.runs };
          this.saved.set(key, entry);
          this.previewEdits = cached.edits;
          this.settled = true;
          this.cacheHits++;
          return cached.wetBits && unpackWet(cached.wetBits);
        }
        this.savedBytes -= cached.bytes;
      }
    }
    if (this.replay) {
      // The first new camera uses the same tile cache as a cold start.
      // Defer expansion until then, keeping reloads and idle views small.
      const blocks = unpackOpeningBlocks(this.replay.bounds, this.replay.runs);
      this.replay = undefined;
      if (blocks) { this.tiles = blocks.tiles; this.codes = blocks.codes; }
    }
    const support = preview && !centerOnly ? supportWindow(bounds) : bounds;
    const cells = preview && new Uint16Array(support.width * support.height);
    let pixels: Uint8Array | null = null;
    const copy = (x: number, y: number, tile: Uint8Array | null, codes?: Uint16Array) => {
      if (tile) copyBlock(pixels ??= new Uint8Array(bounds.width * bounds.height), tile, bounds, x, y);
      if (codes && cells) copyBlock(cells, codes, support, x, y);
    };
    let missing: MaskBounds[] = [];
    for (let y = Math.floor(bounds.y / BLOCK) * BLOCK; y < bounds.y + bounds.height; y += BLOCK)
      for (let x = Math.floor(bounds.x / BLOCK) * BLOCK; x < bounds.x + bounds.width; x += BLOCK) {
        if (domain && (x < domain.x || x >= domain.x + domain.width || y < domain.y || y >= domain.y + domain.height)) continue;
        const key = x + ',' + y, tile = this.tiles.get(key);
        if (tile === undefined) missing.push({ x, y, width: BLOCK, height: BLOCK });
        else {
          this.tiles.delete(key); this.tiles.set(key, tile);
          copy(x, y, tile, this.codes?.get(key));
        }
      }
    if (!missing.length && !cells) return pixels;
    // During motion, read at most 4 MiB of GPU data per batch. The next
    // batch remains cancellable. Keep mask-only fallback reads small.
    const distance = (b: MaskBounds) => (b.x + (BLOCK - bounds.width) / 2 - bounds.x) ** 2 +
      (b.y + (BLOCK - bounds.height) / 2 - bounds.y) ** 2;
    missing.sort((a, b) => distance(a) - distance(b));
    const limit = preview ? (opening ? OPENING_MATERIAL_BLOCKS : 16) : 2;
    // Static blocks still need their scene masks. Keep them out of the
    // first GPU batches so one plane's terrain can share a readback.
    if (preview && !opening && missing.length > limit && source.needsReadback) {
      const terrain: MaskBounds[] = [], other: MaskBounds[] = [];
      for (const block of missing) (source.needsReadback(block) ? terrain : other).push(block);
      missing = terrain.concat(other);
    }
    const plane = (b: MaskBounds) => Math.floor((b.y - WORLD_TOP) / WORLD_HEIGHT);
    let yieldAt = performance.now() + 5;
    while (missing.length) {
      check();
      const first = missing.shift()!;
      const batch = [first];
      for (let i = 0; i < missing.length && batch.length < limit;) {
        if (plane(missing[i]) === plane(first)) batch.push(missing.splice(i, 1)[0]);
        else i++;
      }
      const blocks = batch.map(bounds => ({ bounds, pixels: new Uint8Array(BLOCK * BLOCK),
        cells: cells && new Uint16Array(BLOCK * BLOCK) }));
      const ready = await source.paintBlocks(blocks, signal);
      check();
      if (!ready) return undefined;
      for (const { bounds: { x, y }, pixels: block, cells: codes } of blocks) {
        const tile = block.includes(255) ? block : null;
        const key = x + ',' + y;
        this.tiles.set(key, tile);
        if (codes) this.codes?.set(key, codes);
        if (this.tiles.size > CACHE_LIMIT) {
          const evict = this.tiles.keys().next().value!;
          this.tiles.delete(evict); this.codes?.delete(evict);
        }
        copy(x, y, tile, codes);
      }
      if (missing.length && performance.now() >= yieldAt) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        yieldAt = performance.now() + 5;
      }
    }
    if (cells && preview) {
      if (captured) { await captured; check(); }
      // A still pool can have a light field without any position edits.
      // Only a successful page upload can move the wet mask.
      let frame: PreviewFrame | undefined;
      let solved = false;
      try { frame = await settle(cells, support); solved = true; }
      catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error;
        // Clear the previous patch on a failed solve as on budget exhaustion.
      }
      check();
      if (activate) { await activate; check(); }
      const edits = frame?.edits ?? new Uint32Array();
      let applied = false;
      if (frame?.pages.length) this.previewBounds = bounds;
      try { applied = await preview(bounds, frame?.pages ?? new Uint16Array(), signal); }
      catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error;
        // A failed optional upload must leave regular liquid animation usable.
      }
      check();
      if (applied && !frame?.pages.length) this.previewBounds = undefined;
      this.settled = applied && solved;
      this.previewEdits = applied ? edits.length : 0;
      if (applied) for (const word of edits) {
        const wet = source.wet(word >>> 22);
        if (wet) pixels ??= new Uint8Array(bounds.width * bounds.height);
        if (pixels) pixels[word & 0x3fffff] = wet;
      }
      if (applied && frame && !frame.partial && (frame.pages.length || source.complete())) {
        const saved = this.remember(bounds, coverage, frame, pixels, centerOnly);
        if (initial && saved && frame.pages.length && source.complete()) {
          // Keep compression off the opening draw path. A fast pan or a
          // reseed can evict the source blocks before this optional save.
          const persist = () => {
            if (this.disposed || !this.codes || this.input.current?.() === false) return;
            const runs = packOpeningBlocks(bounds, this.tiles, this.codes);
            if (runs) initial.save({ ...saved, runs });
          };
          if (typeof requestIdleCallback === 'function') requestIdleCallback(persist, { timeout: 500 });
          else setTimeout(persist, 80);
        }
      }
    }
    return pixels;
  }

  stats() {
    let cachedBytes = 0;
    for (const tile of this.tiles.values()) cachedBytes += tile?.byteLength ?? 0;
    return { cachedBlocks: this.tiles.size, cachedBytes, liveReady: !!this.source, ...this.source?.stats(),
      ...(this.codes && { cachedCellBytes: this.codes.size * BLOCK * BLOCK * 2, previewEdits: this.previewEdits,
        cacheHits: this.cacheHits, savedPreviewBytes: this.savedBytes }) };
  }

  destroy() {
    this.disposed = true;
    this.replay = undefined;
    this.tiles.clear(); this.codes?.clear();
    this.saved.clear(); this.savedBytes = 0;
    this.source = this.pending = undefined;
  }
}
