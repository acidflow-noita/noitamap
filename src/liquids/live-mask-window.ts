import { OPENING_MATERIAL_BLOCKS } from '../telescope/liquid-material-query';
import { WORLD_HEIGHT, WORLD_TOP } from '../telescope/terrain-metadata';
import { createLiveLiquidSource, type LiveLiquidInput } from './live-source';
import type { MaskBounds } from './mask-index';
import type { PreviewFrame } from './simulation/settle';

const BLOCK = 256;
const CACHE_LIMIT = 64; // At most 4 MiB of unmasked pixels per active generation.
type Source = Awaited<ReturnType<typeof createLiveLiquidSource>>;
type Raster = Uint8Array | Uint16Array;

function copyBlock(target: Raster, block: Raster, width: number, at: number) {
  for (let i = 0; i < BLOCK * BLOCK; i += BLOCK, at += width)
    target.set(block.subarray(i, i + BLOCK), at);
}

/** Lazily owned by one generated overlay. Keep dry entries too, so neither
 * empty rock nor a clipped static area needs another GPU read on a short pan.
 * Marker cutouts are applied only after assembly, never baked into this cache. */
export class LiveMaskWindow {
  private tiles = new Map<string, Uint8Array | null>();
  // Only a renderer accepting edits retains native codes. Dry blocks can contain
  // powders, so they share the same LRU eviction as wet blocks (8 MiB max).
  private codes?: Map<string, Uint16Array>;
  private previewEdits = 0;
  settled = false;
  private previewBounds?: MaskBounds;
  get hasPreview() { return !!this.previewBounds; }
  private pending?: Promise<Source>;
  private source?: Source;
  private disposed = false;
  constructor(private input: LiveLiquidInput) {}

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
    settle: (cells: Uint16Array) => Promise<PreviewFrame | undefined>, opening = false): Promise<Uint8Array | null | undefined> {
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
    if (preview) this.codes ??= new Map();
    const cells = preview && new Uint16Array(bounds.width * bounds.height);
    let pixels: Uint8Array | null = null;
    const copy = (x: number, y: number, tile: Uint8Array | null, codes?: Uint16Array) => {
      const at = (y - bounds.y) * bounds.width + x - bounds.x;
      if (tile) copyBlock(pixels ??= new Uint8Array(bounds.width * bounds.height), tile, bounds.width, at);
      if (codes && cells) copyBlock(cells, codes, bounds.width, at);
    };
    const missing: MaskBounds[] = [];
    for (let y = bounds.y; y < bounds.y + bounds.height; y += BLOCK)
      for (let x = bounds.x; x < bounds.x + bounds.width; x += BLOCK) {
        if (domain && (x < domain.x || x >= domain.x + domain.width || y < domain.y || y >= domain.y + domain.height)) continue;
        const key = x + ',' + y, tile = this.tiles.get(key);
        if (tile === undefined) missing.push({ x, y, width: BLOCK, height: BLOCK });
        else {
          this.tiles.delete(key); this.tiles.set(key, tile);
          copy(x, y, tile, this.codes?.get(key));
        }
      }
    if (!missing.length && !cells) return pixels;
    // At startup group the draws behind one GPU fence. During navigation
    // keep batches small so an input event can preempt the next pair.
    const distance = (b: MaskBounds) => (b.x + (BLOCK - bounds.width) / 2 - bounds.x) ** 2 +
      (b.y + (BLOCK - bounds.height) / 2 - bounds.y) ** 2;
    missing.sort((a, b) => distance(a) - distance(b));
    const plane = (b: MaskBounds) => Math.floor((b.y - WORLD_TOP) / WORLD_HEIGHT);
    let yieldAt = performance.now() + 5;
    while (missing.length) {
      check();
      const first = missing.shift()!;
      const batch = [first];
      const limit = opening && preview ? OPENING_MATERIAL_BLOCKS : 2;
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
      // A still pool can have a light field without any position edits.
      // Only a successful page upload can move the wet mask.
      let frame: PreviewFrame | undefined;
      let solved = false;
      try { frame = await settle(cells); solved = true; }
      catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error;
        // Clear the previous patch on a failed solve as on budget exhaustion.
      }
      check();
      const edits = frame?.edits ?? new Uint32Array();
      let applied = false;
      if (frame) this.previewBounds = bounds;
      try { applied = await preview(bounds, frame?.pages ?? new Uint16Array(), signal); }
      catch (error) {
        if ((error as Error)?.name === 'AbortError') throw error;
        // A failed optional upload must leave regular liquid animation usable.
      }
      check();
      if (applied && !frame) this.previewBounds = undefined;
      this.settled = applied && solved;
      this.previewEdits = applied ? edits.length : 0;
      if (applied) for (const word of edits) {
        const wet = source.wet(word >>> 22);
        if (wet) pixels ??= new Uint8Array(bounds.width * bounds.height);
        if (pixels) pixels[word & 0x3fffff] = wet;
      }
    }
    return pixels;
  }

  stats() {
    let cachedBytes = 0;
    for (const tile of this.tiles.values()) cachedBytes += tile?.byteLength ?? 0;
    return { cachedBlocks: this.tiles.size, cachedBytes, liveReady: !!this.source, ...this.source?.stats(),
      ...(this.codes && { cachedCellBytes: this.codes.size * BLOCK * BLOCK * 2, previewEdits: this.previewEdits }) };
  }

  destroy() { this.disposed = true; this.tiles.clear(); this.codes?.clear(); this.source = this.pending = undefined; }
}
