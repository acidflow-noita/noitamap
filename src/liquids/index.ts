import type { LiquidMaskInputs, LiquidMaskProvider } from './mask-provider';
import { MAX_MASK_PIXELS } from './mask-index';
import { warmOpeningWorker } from './mask-worker-client';
import { loadLiquidModule } from './load-module';
import type { LiquidOverlay } from './overlay';
import { settleMaterials } from './simulation/mode';
let overlay: LiquidOverlay | undefined, epoch = 0;
let state = 'disabled';

export function clearLiquidWobble() { epoch++; overlay?.destroy(); overlay = undefined; state = 'disabled'; }
// Fetch the worker in parallel with the mask provider and the world. The
// caller has already ruled out baked maps and light mode.
export function prewarmLiquidOpening(viewer: any, zoom: number, signal: AbortSignal) {
  if (!settleMaterials || signal.aborted || !Number.isFinite(zoom) || zoom <= 0) return;
  const width = viewer.canvas?.clientWidth, height = viewer.canvas?.clientHeight;
  // A wide generated opening still needs the bounded central solve.
  if (!width || !height || height / width / (zoom * zoom) > MAX_MASK_PIXELS) return;
  try { warmOpeningWorker(signal); } catch { /* Optional worker, retry on demand. */ }
  void import('./geometry').catch(() => {});
  void import('./live-mask-window').catch(() => {});
  void import('./mask-provider').catch(() => {});
}

// Start loading the small material worker while the terrain renderer links.
// Only a current camera with a live material grid can publish a correction.
export async function prepareLiquidOpening(viewer: any, inputs: LiquidMaskInputs,
  available: Promise<boolean>, signal: AbortSignal): Promise<LiquidMaskProvider | undefined> {
  if (!settleMaterials || !inputs.generated || signal.aborted) return;
  // A stalled optional module or GPU read must not hang the entire map.
  // Start the timeout only once the world itself is ready.
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined, done = false;
  const deadline = new Promise<undefined>(resolve => {
    const cancel = () => { stop.abort(); resolve(undefined); };
    signal.addEventListener('abort', cancel, { once: true });
    void available.then(ready => {
      if (done || stop.signal.aborted) return;
      if (!ready) cancel();
      else timer = setTimeout(cancel, 2500);
    }, cancel);
  });
  try { return await Promise.race([openMasks(viewer, inputs, available, stop.signal), deadline]); }
  finally { done = true; clearTimeout(timer); }
}

async function openMasks(viewer: any, inputs: LiquidMaskInputs, available: Promise<boolean>, signal: AbortSignal) {
  let provider: LiquidMaskProvider | undefined;
  try {
    const { liquidCamera, materialViewBounds } = await import('./geometry');
    const view = () => {
      const { matrix, width, height } = liquidCamera(viewer);
      return materialViewBounds(matrix, width, height);
    };
    const initial = view();
    if (!initial || signal.aborted) return;
    const { LiquidMaskProvider, fitsLiveWindow } = await import('./mask-provider');
    if (signal.aborted || !fitsLiveWindow(initial)) return;
    const masks = provider = new LiquidMaskProvider(inputs);
    signal.addEventListener('abort', () => masks.destroy(), { once: true });
    masks.warm(initial);
    if (await available && !signal.aborted) {
      const bounds = view();
      if (bounds && fitsLiveWindow(bounds)) await masks.prepare(bounds, signal, undefined, 'opening');
    }
    if (!signal.aborted) return masks;
  } catch (error) {
    provider?.destroy();
    if (!signal.aborted) console.warn('[Materials] Opening query unavailable:', error);
  }
}

export function installLiquidWobble(viewer: any, inputs: LiquidMaskInputs,
  opening?: Promise<LiquidMaskProvider | undefined>) {
  clearLiquidWobble();
  const animate = new URLSearchParams(location.search).get('liquidWobble') !== '0' && typeof createImageBitmap === 'function';
  if (!animate && !(settleMaterials && inputs.generated)) return;
  const current = epoch;
  state = 'loading';
  const module = loadLiquidModule(() => import('./overlay'), () => current === epoch);
  void Promise.all([module, opening]).then(([{ LiquidOverlay }, provider]) => {
    if (current !== epoch) return;
    overlay = new LiquidOverlay(viewer, inputs, { provider }); state = 'ready';
    if (!animate) overlay.setEnabled(false);
    // A late import can outlive the first camera save. An overview never
    // requests a mask, so there may be no later worker event to retry it.
    if (inputs.generated && settleMaterials && overlay.materialsReady())
      (viewer.viewer ?? viewer).raiseEvent?.('material-mask-ready', {});
  }).catch(error => {
    if (current !== epoch) return;
    state = 'error'; console.warn('[Liquid wobble] Optional renderer unavailable:', error);
  });
}
export function getLiquidWobbleStats() { return overlay?.stats() ?? { status: state }; }
export function materialsReadyForSnapshot() {
  return !settleMaterials || (overlay?.materialsReady() ?? state !== 'loading');
}
if (typeof window !== 'undefined') (window as any).__liquidWobbleStats = getLiquidWobbleStats;
if (typeof window !== 'undefined') (window as any).__setLiquidWobble = (enabled: boolean) => {
  overlay?.setEnabled(!!enabled); return !!overlay;
};
