// Published tiles already include the marker sprites. Search, hit testing and
// the controls must all use the same policy, even before the navbar mounts.
let active = false;
const listeners = new Set<(baked: boolean) => void>();

export function isBakedSeedView(): boolean { return active; }

export function onBakedSeedChange(listener: (baked: boolean) => void) {
  listeners.add(listener);
}

export function setBakedSeedView(baked: boolean) {
  if (active === baked) return;
  active = baked;
  for (const listener of listeners) listener(active);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('bakedSeedChange', event => setBakedSeedView(!!(event as CustomEvent).detail?.baked));
}
