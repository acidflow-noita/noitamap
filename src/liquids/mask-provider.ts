import { LiquidMaskWorkerClient } from './mask-worker-client';
import type { ViewLiquidMask } from './mask-worker-client';
import { assertMaskBounds, type MaskBounds } from './mask-index';
import { liquidBoundsContain } from './geometry';
import type { LiveLiquidInput } from './live-source';
import type { LiveMaskWindow } from './live-mask-window';
import { settleMaterials } from './simulation/mode';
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

// This spare has no view, seed or material inputs. Transfer ownership once,
// or terminate it if a cancelled link never reaches the direct renderer.
let takeSpare: (() => LiquidMaskWorkerClient) | undefined;
export function warmOpeningWorker(signal: AbortSignal) {
  if (signal.aborted || takeSpare) return;
  const client = new LiquidMaskWorkerClient();
  const take = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', discard);
    takeSpare = undefined;
    return client;
  };
  const discard = () => take().destroy();
  const timer = setTimeout(discard, 10000);
  signal.addEventListener('abort', discard, { once: true });
  takeSpare = take;
  client.warm();
}

function aligned(view: MaskBounds, pad = 0) {
  const x = Math.floor((view.x - pad) / BLOCK) * BLOCK;
  const y = Math.floor((view.y - pad) / BLOCK) * BLOCK;
  return { x, y, width: Math.ceil((view.x + view.width + pad - x) / BLOCK) * BLOCK,
    height: Math.ceil((view.y + view.height + pad - y) / BLOCK) * BLOCK };
}

// A pile on a block seam needs its off-screen support. Don't promise reuse
// of the outer margin itself, or a small pan could expose a truncated pile.
function windowFor(view: MaskBounds, settle: boolean) {
  if (settle) {
    const pad = 64;
    const bounds = aligned(view, pad);
    if ((bounds.width + 2) * (bounds.height + 2) <= 3_000_000) {
      return { bounds, coverage: { x: bounds.x + pad, y: bounds.y + pad,
        width: bounds.width - pad * 2, height: bounds.height - pad * 2 } };
    }
  }
  const bounds = aligned(view);
  return { bounds, coverage: bounds };
}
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
  // Retain one uncut result. The first terrain paint needs material IDs
  // before markers exist. Animation masks must use the final marker cutouts.
  private settled?: { bounds: MaskBounds; coverage: MaskBounds; pixels: Uint8Array | null };
  private generatedPending = false;
  private destroyed = false;
  private preparations = 0;
  private lastPrepareMs = 0;
  constructor(private inputs: LiquidMaskInputs) {}

  warm() {
    this.worker ??= takeSpare?.();
    if (!this.worker) (this.worker = new LiquidMaskWorkerClient()).warm();
    void import('./live-mask-window').catch(() => {});
  }

  readyFor(view: MaskBounds) {
    return !!this.settled && liquidBoundsContain(this.settled.coverage, view);
  }

  clearPreview(signal: AbortSignal) {
    this.settled = undefined;
    return this.live?.clearPreview(signal);
  }

  async prepare(view: MaskBounds, signal: AbortSignal, onProgress?: (mask: ViewLiquidMask) => void, opening = false): Promise<ViewLiquidMask | null> {
    signal.throwIfAborted();
    if (this.destroyed || (!this.inputs.capture && !this.inputs.generated)) return null;
    if (this.settled && this.readyFor(view)) {
      const { pixels, bounds, coverage } = this.settled;
      if (!pixels || opening) return null;
      const mask = await this.worker!.crop(bounds, pixels.slice(), this.inputs.exclusions(bounds), signal);
      signal.throwIfAborted();
      return mask && !this.destroyed ? { ...mask, coverage, complete: true } : null;
    }
    this.settled = undefined;
    const started = performance.now();
    const { bounds, coverage } = windowFor(view, !!this.inputs.generated && settleMaterials);
    const { x, y } = bounds;
    assertMaskBounds(bounds); this.preparations++;
    const generated = bounds.width * bounds.height <= MAX_LIVE_BLOCKS * BLOCK * BLOCK ? this.inputs.generated : undefined;
    const asset = this.inputs.capture && masks[this.inputs.capture];
    const area = generated ? bounds : view;
    const pools = asset?.pools.filter(pool => pool.x < area.x + area.width && pool.y < area.y + area.height &&
      pool.x + pool.width > area.x && pool.y + pool.height > area.y) ?? [];
    this.generatedPending = false;
    // A previous close-up is only a finite rectangle. Do not leave it
    // floating in the terrain when a wider view exceeds the live budget.
    if (!generated && this.live && settleMaterials) {
      await this.live.clearPreview(signal);
      signal.throwIfAborted();
    }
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
        // Keep every captured pool rectangle out of the simulation, including
        // dry holes. Restore its exact wet mask after any generated edits.
        const captured = (target: Uint8Array | Uint16Array, restore?: Uint8Array) => {
          for (const pool of pools) {
            const left = Math.max(0, pool.x - x), right = Math.min(bounds.width, pool.x + pool.width - x);
            const bottom = Math.min(bounds.height, pool.y + pool.height - y);
            for (let row = Math.max(0, pool.y - y); row < bottom; row++) {
              const start = row * bounds.width;
              if (restore) target.set(restore.subarray(start + left, start + right), start + left);
              else target.fill(0, start + left, start + right);
            }
          }
        };
        const live = await this.live?.read(bounds, signal, cells => {
          if (fixed) captured(cells);
          return worker().settle(bounds, cells, signal);
        }, opening);
        signal.throwIfAborted();
        if (this.destroyed) return null;
        this.generatedPending = live === undefined;
        if (live) {
          if (fixed) captured(live, fixed);
          pixels = live;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (this.destroyed || (error as Error)?.name === 'AbortError') return null;
        // A missing optional GPU read must leave captured water usable.
        if (!fixed) throw error;
      }
    }
    if (generated && settleMaterials && this.live?.settled && !this.generatedPending)
      this.settled = { pixels, bounds, coverage };
    if (!pixels || opening) { this.lastPrepareMs = performance.now() - started; return null; }
    if (this.settled) pixels = pixels.slice();
    const mask = await worker().crop(bounds, pixels, this.inputs.exclusions(bounds), signal);
    signal.throwIfAborted(); this.lastPrepareMs = performance.now() - started;
    // Do not reuse a wide, capture-only crop when zooming in to a live view.
    const complete = !this.inputs.generated || (!!generated && !this.generatedPending);
    return mask && !this.destroyed ? { ...mask, coverage, complete } : null;
  }
  stats() { return { preparations: this.preparations, capturedMask: this.inputs.capture !== null, capture: this.inputs.capture,
    generatedPending: this.generatedPending, ...this.live?.stats(), lastPrepareMs: this.lastPrepareMs }; }
  destroy() {
    this.destroyed = true; this.worker?.destroy(); this.live?.destroy(); this.live = undefined; this.settled = undefined;
  }
}
