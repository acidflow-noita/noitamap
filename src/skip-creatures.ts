import { isBakedSeedView, onBakedSeedChange } from "./baked-seed-view";

/** Keep creature markers and search results unless the user opts out.
 * Light mode independently limits the map to the main world. */
const STORAGE_KEY = "noitamap-skip-creatures";

let _enabled = false;
try { _enabled = globalThis.localStorage?.getItem(STORAGE_KEY) === "1"; }
catch { /* Storage is optional on embedded and private maps. */ }

const _listeners: ((enabled: boolean) => void)[] = [];

export function isSkipCreatures(): boolean {
  return _enabled && !isBakedSeedView();
}

export function setSkipCreatures(enabled: boolean): void {
  _enabled = enabled;
  try { globalThis.localStorage?.setItem(STORAGE_KEY, enabled ? "1" : "0"); }
  catch { /* Keep the session preference. */ }
  for (const fn of _listeners) fn(isSkipCreatures());
}

onBakedSeedChange(() => {
  if (_enabled) for (const fn of _listeners) fn(isSkipCreatures());
});

export function onSkipCreaturesChange(cb: (enabled: boolean) => void): void {
  _listeners.push(cb);
}
