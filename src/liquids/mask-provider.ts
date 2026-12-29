import { LiquidMaskWorkerClient } from './mask-worker-client';
import type { ViewLiquidMask } from './mask-worker-client';
import { assertMaskBounds, type MaskBounds } from './mask-index';
import type { LiveLiquidInput } from './live-source';
import type { LiveMaskWindow } from './live-mask-window';
import type { DynamicMapName } from '../data_sources/tile_data';
import { artifact as regularAsset, pools as regularPools } from './holy-mountain-water.json';
import { artifact as plusAsset, pools as plusPools } from './holy-mountain-water-ng-plus.json';
import { artifact as nightmareAsset, pools as nightmarePools } from './holy-mountain-water-nightmare.json';

const masks = {
  'dynamic-main-branch': { artifact: regularAsset, pools: regularPools, url: new URL('./assets/holy-mountain-water.bin.gz', import.meta.url).href },
  'new-game-plus-dynamic-main-branch': { artifact: plusAsset, pools: plusPools, url: new URL('./assets/holy-mountain-water-ng-plus.bin.gz', import.meta.url).href },
  'nightmare-dynamic-main-branch': { artifact: nightmareAsset, pools: nightmarePools, url: new URL('./assets/holy-mountain-water-nightmare.bin.gz', import.meta.url).href },
} satisfies Record<DynamicMapName, unknown>;
const BLOCK = 256;
const MAX_LIVE_BLOCKS = 48; // At most 3 MiB for a settled view, including edge padding.
export interface LiquidMaskInputs {
  capture: DynamicMapName | null;
  generated?(): LiveLiquidInput | undefined;
  exclusions(bounds: MaskBounds): readonly MaskBounds[];
}

/** Captured pools also work on static and published maps. Only a generated
 * viewer with a settled, close camera can open the optional material reader. */
export class LiquidMaskProvider {
  private worker?: LiquidMaskWorkerClient;
  private live?: LiveMaskWindow;
  private generatedPending = false;
  private destroyed = false;
  private preparations = 0;
  private lastPrepareMs = 0;
  constructor(private inputs: LiquidMaskInputs) {}

  async prepare(view: MaskBounds, signal: AbortSignal, onProgress?: (mask: ViewLiquidMask) => void): Promise<ViewLiquidMask | null> {
    signal.throwIfAborted();
    if (this.destroyed || (!this.inputs.capture && !this.inputs.generated)) return null;
    const started = performance.now();
    const x = Math.floor(view.x / BLOCK) * BLOCK, y = Math.floor(view.y / BLOCK) * BLOCK;
    const bounds = { x, y, width: Math.ceil((view.x + view.width - x) / BLOCK) * BLOCK,
      height: Math.ceil((view.y + view.height - y) / BLOCK) * BLOCK };
    assertMaskBounds(bounds); this.preparations++;
    const generated = bounds.width * bounds.height <= MAX_LIVE_BLOCKS * BLOCK * BLOCK ? this.inputs.generated : undefined;
    const asset = this.inputs.capture && masks[this.inputs.capture];
    const area = generated ? bounds : view;
    const pools = asset?.pools.filter(pool => pool.x < area.x + area.width && pool.y < area.y + area.height &&
      pool.x + pool.width > area.x && pool.y + pool.height > area.y) ?? [];
    this.generatedPending = false;
    if (!generated && !pools.length) return null;
    const worker = () => this.worker ??= new LiquidMaskWorkerClient();
    const fixed = asset && pools.length ? await worker().paint(bounds,
      [{ url: asset.url, bytes: asset.artifact.bytes, sha256: asset.artifact.sha256 }], signal) : null;
    signal.throwIfAborted();
    let pixels = fixed;
    if (generated) {
      if (fixed && onProgress && !this.live) {
        const partial = await worker().crop(bounds, fixed.slice(), this.inputs.exclusions(bounds), signal);
        signal.throwIfAborted();
        if (partial) onProgress({ ...partial, complete: false });
      }
      try {
        if (!this.live) {
          const { LiveMaskWindow } = await import('./live-mask-window');
          signal.throwIfAborted();
          if (this.destroyed) return null;
          const input = generated();
          if (input) this.live = new LiveMaskWindow(input);
        }
        const live = await this.live?.read(bounds, signal);
        signal.throwIfAborted();
        if (this.destroyed) return null;
        this.generatedPending = live === undefined;
        if (live) {
          // Restore the precise captured shape, including dry holes inside
          // each pool. Generated material may be visible right beside it.
          if (fixed) for (const pool of pools) {
            const left = Math.max(0, pool.x - x), right = Math.min(bounds.width, pool.x + pool.width - x);
            const bottom = Math.min(bounds.height, pool.y + pool.height - y);
            for (let row = Math.max(0, pool.y - y); row < bottom; row++) {
              const start = row * bounds.width;
              live.set(fixed.subarray(start + left, start + right), start + left);
            }
          }
          pixels = live;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (this.destroyed || (error as Error)?.name === 'AbortError') return null;
        // A missing optional GPU read must leave captured water usable.
        if (!fixed) throw error;
      }
    }
    if (!pixels) { this.lastPrepareMs = performance.now() - started; return null; }
    const mask = await worker().crop(bounds, pixels, this.inputs.exclusions(bounds), signal);
    signal.throwIfAborted(); this.lastPrepareMs = performance.now() - started;
    // Do not reuse a wide, capture-only crop when zooming in to a live view.
    const complete = !this.inputs.generated || (!!generated && !this.generatedPending);
    return mask && !this.destroyed ? { ...mask, coverage: bounds, complete } : null;
  }
  stats() { return { preparations: this.preparations, capturedMask: this.inputs.capture !== null, capture: this.inputs.capture,
    generatedPending: this.generatedPending, ...this.live?.stats(), lastPrepareMs: this.lastPrepareMs }; }
  destroy() {
    this.destroyed = true; this.worker?.destroy(); this.live?.destroy(); this.live = undefined;
  }
}
