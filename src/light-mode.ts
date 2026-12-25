import { mapSetting, writeMapSetting } from './map-settings';

/** Only an explicit w=1 omits the east and west worlds. */
let _enabled = mapSetting('w');

const _listeners: ((enabled: boolean) => void)[] = [];

export function isLightMode(): boolean {
  return _enabled;
}

export function setLightMode(enabled: boolean): void {
  _enabled = enabled;
  writeMapSetting('w', enabled);
  for (const fn of _listeners) fn(enabled);
}

export function onLightModeChange(cb: (enabled: boolean) => void): void {
  _listeners.push(cb);
}
