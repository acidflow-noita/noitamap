import { mapSetting, writeMapSetting } from './map-settings';

let _enabled = !mapSetting('pa');

const _listeners: ((enabled: boolean) => void)[] = [];

export function isPortalAnimations(): boolean {
  return _enabled;
}

export function setPortalAnimations(enabled: boolean): void {
  _enabled = enabled;
  writeMapSetting('pa', !enabled);
  for (const fn of _listeners) fn(enabled);
}

export function onPortalAnimationsChange(cb: (enabled: boolean) => void): void {
  _listeners.push(cb);
}
