import { WORLD_HEIGHT, WORLD_TOP } from '../telescope/terrain-metadata';
import { createLiveLiquidSource, type LiveLiquidInput } from './live-source';
import type { MaskBounds } from './mask-index';

const BLOCK = 256;
const CACHE_LIMIT = 64; // At most 4 MiB of unmasked pixels per active generation.
type Source = Awaited<ReturnType<typeof createLiveLiquidSource>>;

/** Lazily owned by one generated overlay. Keep dry entries too, so neither
 * empty rock nor a clipped static area needs another GPU read on a short pan.
 * Marker cutouts are applied only after assembly, never baked into this cache. */
export class LiveMaskWindow {
  private tiles = new Map<string, Uint8Array | null>();
  private pending?: Promise<Source>;
  private source?: Source;
  private disposed = false;
  constructor(private input: LiveLiquidInput) {}

  async read(bounds: MaskBounds, signal: AbortSignal): Promise<Uint8Array | null | undefined> {
    const check = () => {
      signal.throwIfAborted();
      if (this.disposed || this.input.current?.() === false) throw new DOMException('Retired liquid view', 'AbortError');
    };
    check();
    const domain = this.input.bounds;
    let pixels: Uint8Array | null = null;
    const copy = (x: number, y: number, tile: Uint8Array | null) => {
      if (!tile) return;
      const target = pixels ??= new Uint8Array(bounds.width * bounds.height);
      let at = (y - bounds.y) * bounds.width + x - bounds.x;
      for (let row = 0; row < BLOCK; row++, at += bounds.width)
        target.set(tile.subarray(row * BLOCK, (row + 1) * BLOCK), at);
    };
    const missing: MaskBounds[] = [];
    for (let y = bounds.y; y < bounds.y + bounds.height; y += BLOCK)
      for (let x = bounds.x; x < bounds.x + bounds.width; x += BLOCK) {
        if (domain && (x < domain.x || x >= domain.x + domain.width || y < domain.y || y >= domain.y + domain.height)) continue;
        const key = x + ',' + y, tile = this.tiles.get(key);
        if (tile === undefined) missing.push({ x, y, width: BLOCK, height: BLOCK });
        else {
          this.tiles.delete(key); this.tiles.set(key, tile);
          copy(x, y, tile);
        }
      }
    if (!missing.length) return pixels;
    const source = await (this.pending ??= createLiveLiquidSource(this.input));
    check();
    this.source = source;
    if (!source) { this.pending = undefined; return undefined; }

    // The backend gives every foreground frame priority over this one pair.
    // Revisit the center first if input interrupts a larger view.
    const distance = (b: MaskBounds) => (b.x + (BLOCK - bounds.width) / 2 - bounds.x) ** 2 +
      (b.y + (BLOCK - bounds.height) / 2 - bounds.y) ** 2;
    missing.sort((a, b) => distance(a) - distance(b));
    const plane = (b: MaskBounds) => Math.floor((b.y - WORLD_TOP) / WORLD_HEIGHT);
    let yieldAt = performance.now() + 5;
    while (missing.length) {
      check();
      const first = missing.shift()!;
      const next = missing.findIndex(block => plane(block) === plane(first));
      const pair = next < 0 ? [first] : [first, missing.splice(next, 1)[0]];
      const blocks = pair.map(bounds => ({ bounds, pixels: new Uint8Array(BLOCK * BLOCK) }));
      const ready = await source.paintBlocks(blocks, signal);
      check();
      if (!ready) return undefined;
      for (const { bounds: { x, y }, pixels: block } of blocks) {
        const tile = block.includes(255) ? block : null;
        this.tiles.set(x + ',' + y, tile);
        if (this.tiles.size > CACHE_LIMIT) this.tiles.delete(this.tiles.keys().next().value!);
        copy(x, y, tile);
      }
      if (missing.length && performance.now() >= yieldAt) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        yieldAt = performance.now() + 5;
      }
    }
    return pixels;
  }

  stats() {
    let cachedBytes = 0;
    for (const tile of this.tiles.values()) cachedBytes += tile?.byteLength ?? 0;
    return { cachedBlocks: this.tiles.size, cachedBytes, liveReady: !!this.source, ...this.source?.stats() };
  }

  destroy() { this.disposed = true; this.tiles.clear(); this.source = this.pending = undefined; }
}
