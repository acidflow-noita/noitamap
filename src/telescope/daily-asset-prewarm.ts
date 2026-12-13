import { backgroundAssetYield } from './background-idle';
import { prepareDailyAssetsOffThread } from './daily-asset-worker-client';
import { useRenderPerfGeneration } from '../renderer_settings';

const QUIET_MS = 1500;
type Connection = EventTarget & { saveData?: boolean };
export type DailyWarmupView = 'baked' | 'live';

/** One visible tab downloads the next missing source file after the map is
 * quiet. Foreground map requests never acquire or wait for this lock. */
export function scheduleMapAssetWarmup(viewer: any, generationBusy: () => boolean,
  dynamic?: { dailyView(): DailyWarmupView | undefined; warm(signal: AbortSignal, view: DailyWarmupView): Promise<void> }) {
  const osd = viewer.viewer ?? viewer;
  const connection = (navigator as Navigator & { connection?: Connection }).connection;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt: AbortController | undefined;
  let downloadsDone = true, dynamicDone = false;
  try { downloadsDone = !navigator.locks || !globalThis.caches; }
  catch { /* Storage-restricted frames can still display the map. */ }
  let disposed = false, dragging = false, suspended = false;
  let retryMs = QUIET_MS;
  let channel: BroadcastChannel | undefined;
  try { channel = new BroadcastChannel('noitamap-map-activity'); } catch { /* Optional cross-tab signals. */ }
  let broadcastAt = -Infinity;
  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    attempt?.abort();
    attempt = undefined;
  }
  function dailyView() { return dynamicDone ? undefined : dynamic?.dailyView(); }
  function eligible() {
    return !disposed && (!downloadsDone || dailyView()) && !suspended && !document.hidden && !dragging &&
      navigator.onLine !== false && !connection?.saveData && !generationBusy();
  }
  function busy() {
    if (osd.isAnimating?.() || osd.imageLoader?.jobsInProgress > 0) return true;
    for (let i = 0; i < (osd.world?.getItemCount?.() ?? 0); i++)
      if (osd.world.getItemAt(i)?.source?.isInstantTerrainBusy?.()) return true;
    return false;
  }
  function bakedTilesReady() {
    let attached = false;
    for (let i = 0; i < osd.world.getItemCount(); i++) {
      const item = osd.world.getItemAt(i);
      if (!item.source?.__bakedDzi) continue;
      attached = true;
      if (item.getDrawArea() && !item.getFullyLoaded()) return false;
    }
    return attached;
  }
  function schedule(delay = QUIET_MS) {
    if (eligible() && !timer && !attempt) timer = setTimeout(start, delay);
  }
  function activity(announce = true) {
    if (disposed) return;
    if (announce && !document.hidden && performance.now() - broadcastAt >= 500) {
      channel?.postMessage('busy');
      broadcastAt = performance.now();
    }
    cancel();
    schedule();
  }
  async function start() {
    timer = undefined;
    if (!eligible()) return;
    if (busy()) { schedule(); return; }
    const owner = attempt = new AbortController();
    const signal = owner.signal;
    try {
      await backgroundAssetYield(signal);
      if (signal.aborted || !eligible() || busy()) return;
      const view = dailyView();
      if (dynamic && view) {
        if (view === 'baked' && !bakedTilesReady()) return;
        await dynamic.warm(signal, view);
        if (signal.aborted) return;
        dynamicDone = true;
      }
      if (downloadsDone) return;
      await navigator.locks.request('noitamap-source-download', { signal }, async () => {
        if (signal.aborted || !eligible() || busy()) return;
        const result = await prepareDailyAssetsOffThread({
          baseUrl: new URL('./', document.baseURI).href, fullPixels: useRenderPerfGeneration(),
        }, signal, error => console.debug('[Map asset cache]', error));
        if (!signal.aborted) downloadsDone = result.failures === 0;
        if (!downloadsDone) retryMs = Math.min(Math.max(15000, retryMs * 2), 300000);
      });
    } catch (error) {
      if (!signal.aborted) {
        console.warn('[Map warmup] Preparation failed, will retry', error);
        retryMs = Math.min(Math.max(15000, retryMs * 2), 300000);
      }
    } finally {
      if (attempt === owner) { attempt = undefined; schedule(retryMs); }
    }
  }
  const changed = () => activity();
  const local = () => activity(false);
  const press = () => { dragging = true; changed(); };
  const release = () => { dragging = false; changed(); };
  const leave = () => { suspended = true; cancel(); };
  const enter = () => { suspended = false; local(); };
  const inputEvents = ['pointerdown', 'wheel', 'keydown'] as const;
  const handlers: [string, () => void][] = [
    ['pan', changed], ['zoom', changed], ['resize', changed], ['animation-start', changed],
    ['animation-finish', changed], ['map-change-start', changed], ['canvas-press', press],
    ['canvas-release', release], ['canvas-drag-end', release], ['before-destroy', dispose],
  ];
  function dispose() {
    disposed = true; cancel(); channel?.close();
    for (const [name, fn] of handlers) osd.removeHandler?.(name, fn);
    for (const name of inputEvents) document.removeEventListener(name, changed, true);
    document.removeEventListener('visibilitychange', local);
    window.removeEventListener('offline', local); window.removeEventListener('online', local);
    window.removeEventListener('pagehide', leave); window.removeEventListener('pageshow', enter);
    connection?.removeEventListener('change', local);
  }
  if (typeof Worker === 'undefined' || (downloadsDone && !dynamic)) {
    dispose();
    return { changed: local, dispose };
  }
  for (const [name, fn] of handlers) osd.addHandler?.(name, fn);
  // Menus and search receive input outside OSD. Yield background work as
  // soon as the visitor acts, including while the camera stays still.
  for (const name of inputEvents) document.addEventListener(name, changed, { capture: true, passive: true });
  if (channel) channel.onmessage = local;
  document.addEventListener('visibilitychange', local);
  window.addEventListener('offline', local); window.addEventListener('online', local);
  window.addEventListener('pagehide', leave); window.addEventListener('pageshow', enter);
  connection?.addEventListener('change', local);
  schedule();
  return { changed, dispose };
}
