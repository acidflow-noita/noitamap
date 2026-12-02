import RetentionWorker from './baked-retention-worker?worker';
import { fetchDailySeed, fetchPreviousDailySeed } from '../data_sources/daily_seed';
import { isLocalBakeView, probeBakedDZIs, type BakedDziPlacement, type BakedMapPrefix } from './baked-dzi-loader';
import type { PublishedPair } from './baked-retention';

type Group = PublishedPair['group'];
const pending = new Set<Group>();
const clockDay = (date: number) => new Date(date).toISOString().slice(0, 10);
const receiptKey = (group: Group) => 'noitamap-bake-retention-v1/' + group;

function keep(pair: PublishedPair): Promise<boolean> {
  return new Promise(resolve => {
    const worker = new RetentionWorker();
    const stop = (ok: boolean) => { clearTimeout(timeout); worker.terminate(); resolve(ok); };
    const timeout = setTimeout(() => stop(false), 120000);
    worker.onmessage = event => stop(event.data === true);
    worker.onerror = worker.onmessageerror = () => stop(false);
    worker.postMessage(pair);
  });
}

function complete(placements: BakedDziPlacement[]) {
  return placements.length === 3 && placements.every(p => p.publication) &&
    new Set(placements.map(p => p.pw)).size === 3;
}

/** Only confirmed, complete publications can retire a seed. A half-uploaded
 * Yesterday or a failed identity read leaves both previous archives usable. */
export function confirmBakedPublication(prefix: BakedMapPrefix, seed: number, placements: BakedDziPlacement[], checked: number) {
  if (prefix === 'nightmare' || isLocalBakeView() || typeof Worker !== 'function' ||
    typeof indexedDB === 'undefined' || !complete(placements)) return;
  const group = prefix.startsWith('ng-plus-') ? 'ng1' : 'regular';
  const slot = prefix.includes('previous') ? 1 : 0;
  const key = receiptKey(group);
  try {
    const receipt = JSON.parse(localStorage.getItem(key) || 'null');
    if (receipt?.day === clockDay(checked) && receipt.seeds?.[slot] === seed) return;
    if (!receipt) localStorage.setItem(key, '{}');
  } catch { /* IndexedDB is independent of localStorage. */ }
  if (pending.has(group)) return;
  pending.add(group);
  const check = async () => {
    const seeds = await Promise.all([fetchDailySeed(), fetchPreviousDailySeed()]);
    if (!seeds[0] || !seeds[1] || seeds[slot] !== seed || seeds[0] === seeds[1]) return;
    const prefixes = group === 'regular' ? ['daily', 'previous-daily'] as const : ['ng-plus-daily', 'ng-plus-previous-daily'] as const;
    const other = await probeBakedDZIs(prefixes[1 - slot], seeds[1 - slot]!, AbortSignal.timeout(10000), undefined, false);
    if (!other.baked || !complete(other.placements) || clockDay(checked) !== clockDay(Date.now())) return;
    const slots = seeds.map((value, i) => ({ seed: value!, indices: (i === slot ? placements : other.placements)
      .flatMap(p => p.tileIndex ? [p.tileIndex] : []) }));
    if (await keep({ group, checked, slots })) {
      const current = JSON.parse(localStorage.getItem(key) || 'null');
      if (!(current?.checked > checked)) localStorage.setItem(key, JSON.stringify({ day: clockDay(checked), checked, seeds }));
    }
  };
  setTimeout(() => { void check().catch(() => {}).finally(() => pending.delete(group)); }, 2000);
}

/** A visitor who returns to a captured map can also release old Daily data.
 * Only probe modes for which this browser has previously cached a bake. */
export function refreshVisitedBakes() {
  if (typeof Worker !== 'function' || typeof indexedDB === 'undefined' || document.hidden || navigator.onLine === false || isLocalBakeView()) return;
  for (const group of ['regular', 'ng1'] as const) {
    try {
      const receipt = JSON.parse(localStorage.getItem(receiptKey(group)) || 'null');
      if (receipt && receipt.day !== clockDay(Date.now()) && !pending.has(group))
        void fetchDailySeed().then(seed => probeBakedDZIs(group === 'regular' ? 'daily' : 'ng-plus-daily', seed)).catch(() => {});
    } catch { /* Static maps do not depend on Daily storage. */ }
  }
}
