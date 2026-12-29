import { getDateAndTime } from '../worldgen/generation-settings';
import { connectMarkerScans } from './poi-spatial-index';
import { canScanEditedWorld, generateDynamicMap, type GenerateOptions } from './telescope-adapter';
import type { WorldInventory } from './world-inventory';

type Scans = ReturnType<typeof connectMarkerScans>;
type Inputs = Pick<GenerateOptions, 'unlocks' | 'pillarFlags'>;
export type EditedWorld = NonNullable<ReturnType<typeof scanEditedWorld>>;

/** The scanner can run before submission. Only the foreground request may
 * start the renderer, send rooms to the painters, publish POIs or save. */
export function scanEditedWorld(seed: number, { unlocks, pillarFlags }: Inputs) {
  if (!canScanEditedWorld()) return;
  const controller = new AbortController();
  const { signal } = controller;
  const calendar = getDateAndTime();
  let scans: Scans, inventory: WorldInventory | undefined;
  // A worker may finish before the other two. Retire its private cache
  // copy on cancellation, even if the complete inventory never arrives.
  function trackSnapshot(port: MessagePort) {
    const discard = () => {
      try { port.postMessage('discard'); } catch { /* Already released. */ }
      port.close();
    };
    if (signal.aborted) discard();
    else signal.addEventListener('abort', discard, { once: true });
  }
  let owner: GenerateOptions | undefined;
  const queued: ((request: GenerateOptions) => void)[] = [];
  function deliver(send: (request: GenerateOptions) => void) {
    if (signal.aborted) return;
    if (owner) send(owner);
    else queued.push(send);
  }
  function cancel() {
    if (signal.aborted) return;
    controller.abort();
    scans?.cancel();
    queued.length = 0;
  }
  const world = generateDynamicMap({
    seed, workerLayout: 'required', signal, calendar, unlocks, pillarFlags,
    onInventory: value => { inventory = value; }, onSnapshotPort: trackSnapshot,
    markerPorts: (worlds, center) => (scans = connectMarkerScans(seed, center, worlds, signal))?.ports,
    onTerrainReady: terrain => {
      scans?.terrain(terrain);
      deliver(request => request.onTerrainReady?.(terrain));
    },
    onSceneBatch: (layers, scenes) => deliver(request => request.onSceneBatch?.(layers, scenes)),
  });
  void world.catch(cancel); // Submit always has the ordinary generator as a fallback.

  async function take(request: GenerateOptions, receive: (value: Scans) => void) {
    const day = request.calendar;
    if (signal.aborted || seed !== request.seed || !request.signal || !request.onInventory ||
        day?.day !== calendar.day || day.month !== calendar.month || day.year !== calendar.year) {
      cancel();
      return generateDynamicMap(request);
    }
    request.signal.addEventListener('abort', cancel, { once: true });
    try {
      request.signal.throwIfAborted();
      owner = request;
      for (const send of queued.splice(0)) send(request);
      const result = await world;
      request.signal.throwIfAborted();
      if (!inventory) throw new Error('Incomplete edited world');
      receive(scans);
      request.onInventory(inventory);
      // Seed selection owns the sky clock, even for a completed scan.
      return { ...result, calendar: day, skyStartedAt: request.skyStartedAt };
    } catch {
      cancel();
      request.signal.throwIfAborted();
      return generateDynamicMap(request);
    } finally {
      request.signal.removeEventListener('abort', cancel);
    }
  }
  return { take, cancel };
}
