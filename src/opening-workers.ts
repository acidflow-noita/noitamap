import SceneWorker from './telescope/prepared-scenes-worker?worker';
import SearchWorker from './search/world-search-worker?worker';
import { useParallelPipeline } from './telescope/parallel-pipeline';

export const previousTerrain = 'noitamap-previous-terrain';
const launch = {
  terrain: () => new Worker(new URL('./telescope/instant-terrain-worker.ts', import.meta.url), { type: 'module' }),
  images: () => new Worker(new URL('./telescope/recent-scene-worker.ts', import.meta.url), { type: 'module' }),
  scenes: () => new SceneWorker(),
  pixels: () => new SceneWorker(),
  search: () => new SearchWorker(),
};
type Role = keyof typeof launch;
const waiting = new Map<Role, { worker: Worker; release(): void }>();

export function previousTerrainSeed(seed: number): boolean {
  try {
    const prior = sessionStorage.getItem(previousTerrain);
    return !!prior && prior.length <= 8192 && JSON.parse(prior)?.[2] === seed;
  } catch { return false; }
}

/** Start just the scripts on a same-tab reload, before the large viewer
 * and toolbar imports. Only a normal consumer can send a job, after all
 * the usual route, version and seed checks. Never reuse a busy worker. */
export function warmOpeningWorkers(seed: number) {
  if (!useParallelPipeline() || waiting.size || !previousTerrainSeed(seed)) return;
  for (const role of Object.keys(launch) as Role[]) {
    try {
      const worker = launch[role]();
      const release = () => {
        clearTimeout(timeout);
        worker.onerror = null;
        waiting.delete(role);
      };
      const discard = () => { release(); worker.terminate(); };
      const timeout = setTimeout(discard, 4000);
      worker.onerror = discard;
      waiting.set(role, { worker, release });
    } catch { /* Ordinary callers have their own fallback. */ }
  }
}

export function openingWorker(role: Role): Worker {
  const slot = waiting.get(role);
  if (!slot) return launch[role]();
  slot.release();
  return slot.worker;
}
