// Each key maps to its non-default value. The absence of a key always has
// the same meaning, independent of viewport, device or earlier visits.
const active = { sf: '1', w: '1', cr: '0', pa: '0', cl: '1' } as const;
type Setting = keyof typeof active;
export const mapSettingKeys = Object.keys(active) as Setting[];

export function mapSetting(key: Setting, params = new URLSearchParams(globalThis.window?.location?.search)) {
  return params.get(key) === active[key];
}

export function normalizeMapSettings(params: URLSearchParams) {
  for (const key of mapSettingKeys) {
    if (!params.has(key)) continue;
    if (!mapSetting(key, params)) params.delete(key);
    else params.set(key, active[key]);
  }
}

function signature(params: URLSearchParams) {
  return mapSettingKeys.filter(key => mapSetting(key, params)).join(',');
}

let applied: string;
export function writeMapSetting(key: Setting, enabled: boolean) {
  if (!globalThis.window?.location?.href || !window.history) return;
  const url = new URL(window.location.href);
  if (enabled) url.searchParams.set(key, active[key]);
  else url.searchParams.delete(key);
  normalizeMapSettings(url.searchParams);
  window.history.replaceState(window.history.state, '', url);
  applied = signature(url.searchParams);
}

// A restored history entry can select a different set of worlds or require
// live terrain. Reopen it before a camera update overwrites its settings.
export function watchMapSettings(reload = () => window.location.reload()) {
  applied = signature(new URLSearchParams(window.location.search));
  const restore = () => {
    const next = signature(new URLSearchParams(window.location.search));
    if (next === applied) return;
    applied = next;
    reload();
  };
  window.addEventListener('popstate', restore);
  window.addEventListener('pageshow', restore);
  return () => {
    window.removeEventListener('popstate', restore);
    window.removeEventListener('pageshow', restore);
  };
}
