import { LiquidMaskWorkerClient } from './mask-worker-client';
import type { ViewLiquidMask } from './mask-worker-client';
import { assertMaskBounds, type MaskBounds } from './mask-index';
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
export interface LiquidMaskInputs {
  capture: DynamicMapName | null;
  exclusions(bounds: MaskBounds): readonly MaskBounds[];
}

/** Only the captured Holy Mountain water pools animate. No terrain material
 * queries or Daily sidecar downloads are needed for this fixed geometry. */
export class LiquidMaskProvider {
  private worker?: LiquidMaskWorkerClient;
  private destroyed = false;
  private preparations = 0;
  private lastPrepareMs = 0;
  constructor(private inputs: LiquidMaskInputs) {}
  async prepare(view: MaskBounds, signal: AbortSignal, _onProgress?: (mask: ViewLiquidMask) => void): Promise<ViewLiquidMask | null> {
    signal.throwIfAborted(); if (this.destroyed || !this.inputs.capture) return null;
    const { pools, artifact, url } = masks[this.inputs.capture];
    const started = performance.now();
    const x = Math.floor(view.x / BLOCK) * BLOCK, y = Math.floor(view.y / BLOCK) * BLOCK;
    const bounds = { x, y, width: Math.ceil((view.x + view.width - x) / BLOCK) * BLOCK,
      height: Math.ceil((view.y + view.height - y) / BLOCK) * BLOCK };
    assertMaskBounds(bounds); this.preparations++;
    // Do not even start the mask worker while looking at other liquids/areas.
    if (!pools.some(pool => pool.x < view.x + view.width && pool.y < view.y + view.height &&
      pool.x + pool.width > view.x && pool.y + pool.height > view.y)) return null;
    const worker = this.worker ??= new LiquidMaskWorkerClient();
    const pixels = await worker.paint(bounds, [{ url, bytes: artifact.bytes, sha256: artifact.sha256 }], signal);
    signal.throwIfAborted();
    const mask = await worker.crop(bounds, pixels, this.inputs.exclusions(bounds), signal);
    signal.throwIfAborted(); this.lastPrepareMs = performance.now() - started;
    return mask ? { ...mask, coverage: bounds, complete: true } : null;
  }
  stats() { return { preparations: this.preparations, capturedMask: this.inputs.capture !== null, capture: this.inputs.capture,
    generatedPending: false, lastPrepareMs: this.lastPrepareMs }; }
  destroy() { this.destroyed = true; this.worker?.destroy(); }
}
