import { mapSetting, writeMapSetting } from './map-settings';
import { isBakedSeedView, onBakedSeedChange } from "./baked-seed-view";

/** Keep creature markers and search results unless the user opts out.
 * Light mode independently limits the map to the main world. */
let _enabled = mapSetting('cr');

const _listeners: ((enabled: boolean) => void)[] = [];

export function isSkipCreatures(): boolean {
  return _enabled && !isBakedSeedView();
}

export function setSkipCreatures(enabled: boolean): void {
  _enabled = enabled;
  writeMapSetting('cr', enabled);
  for (const fn of _listeners) fn(isSkipCreatures());
}

onBakedSeedChange(() => {
  if (_enabled) for (const fn of _listeners) fn(isSkipCreatures());
});

export function onSkipCreaturesChange(cb: (enabled: boolean) => void): void {
  _listeners.push(cb);
}
