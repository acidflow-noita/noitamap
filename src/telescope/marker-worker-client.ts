import { shareWorldKernel } from './world-kernel';
import MarkerIndexWorker from './marker-index-worker?worker';
import { desktopInput } from './desktop-input';
import type { AtlasEntry } from './marker-projection';

type Slot = { worker: Worker; epoch: number; atlas?: Record<string, AtlasEntry> };
let idle: Slot | undefined, epoch = 0;
let expiry: ReturnType<typeof setTimeout> | undefined;

export function mayRetainMarkerWorker() {
  const nav = globalThis.navigator as (Navigator & { deviceMemory?: number }) | undefined;
  return typeof Worker !== 'undefined' && !!nav && (!nav.maxTouchPoints || desktopInput(nav)) && nav.hardwareConcurrency >= 4 &&
    (nav.deviceMemory === undefined || nav.deviceMemory >= 4);
}

/** Only a finished or unused worker may be leased. Cancelled projections
 * terminate instead of sharing any pending messages with the next map. */
export function takeMarkerWorker(): Slot {
  const next = idle;
  idle = undefined;
  clearTimeout(expiry);
  return next ?? { worker: shareWorldKernel(new MarkerIndexWorker()), epoch };
}

export function releaseMarkerWorker(slot: Slot) {
  const { worker } = slot;
  if (!mayRetainMarkerWorker() || slot.epoch !== epoch || idle) { worker.terminate(); return; }
  idle = slot;
  const retire = () => {
    if (idle === slot) discardMarkerWorker();
  };
  worker.onmessage = worker.onerror = worker.onmessageerror = retire;
  expiry = setTimeout(retire, 15000);
}

/** Start the idle worker alongside layout or verified publication metadata. */
export function warmMarkerWorker(mode?: 'generated') {
  if (!mayRetainMarkerWorker()) return;
  try {
    if (!idle) releaseMarkerWorker(takeMarkerWorker());
    if (mode === 'generated' && idle && !idle.atlas) idle.worker.postMessage({ type: 'modules' });
  } catch { /* Ordinary projection can fall back on the UI thread. */ }
}

export function discardMarkerWorker() {
  epoch++;
  const slot = idle;
  idle = undefined;
  clearTimeout(expiry);
  slot?.worker.terminate();
}
