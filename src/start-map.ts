import { mapSetting } from './map-settings';

const mapKeys = ['m', 'map', 'se', 'seed', 'ds', 'ng', 'nb'];
export const CLASSIC_SEED = 786433191;

export function classicFirst() {
  return mapSetting('cl');
}

/** The lock belongs to the URL. Keep only the route to return to in this
 * history entry, so an unrelated visit or a shared link cannot inherit it. */
export function applyClassicLock(url: URL, entry?: { classicReturn?: string }): boolean {
  const params = url.searchParams;
  if (!mapSetting('cl', params)) return false;
  const requested = new URLSearchParams();
  for (const name of mapKeys) {
    const value = params.get(name);
    if (value !== null) requested.set(name, value);
    params.delete(name);
  }
  const map = requested.get('m') ?? requested.get('map');
  if ((map && map !== 'r' && map !== 'regular-main-branch') || requested.has('se') ||
      requested.has('seed') || requested.has('ds')) {
    if (entry) entry.classicReturn = requested.toString();
    for (const name of ['poi', 'pid', 'targetPoiId', 'spawn']) params.delete(name);
  }
  params.delete('sr');
  params.delete('seedReport');
  params.set('m', 'r');
  return true;
}

export function initStartMapToggle(toggle: HTMLInputElement | null, beforeChange?: () => void,
  reload = () => window.location.reload()) {
  if (!toggle) return;
  toggle.checked = classicFirst();
  toggle.addEventListener('change', () => {
    beforeChange?.();
    const url = new URL(window.location.href);
    const entry = { ...history.state };
    if (toggle.checked) {
      url.searchParams.set('cl', '1');
      applyClassicLock(url, entry);
    } else {
      url.searchParams.delete('cl');
      url.searchParams.delete('m');
      const requested = new URLSearchParams(entry.classicReturn);
      delete entry.classicReturn;
      for (const name of mapKeys) {
        const value = requested.get(name);
        if (value !== null) url.searchParams.set(name, value);
      }
      if (!url.searchParams.has('m') && !url.searchParams.has('map')) url.searchParams.set('m', 'dy');
    }
    history.replaceState(entry, '', url);
    reload();
  });
}
