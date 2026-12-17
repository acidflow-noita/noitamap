const key = 'noitamap-classic-first';
const resumeKey = 'noitamap-before-classic';
const mapKeys = ['m', 'map', 'se', 'seed', 'ds', 'ng', 'nb'];
export const CLASSIC_SEED = 786433191;

export function classicFirst() {
  try { return localStorage.getItem(key) === '1'; }
  catch { return false; }
}

/** Normalize before starting workers or reading a seed. Keep the camera and
 * remember only the requested map in this tab, never an entire mod/auth URL. */
export function applyClassicLock(url: URL): boolean {
  if (!classicFirst()) return false;
  const params = url.searchParams;
  const requested = new URLSearchParams();
  for (const name of mapKeys) {
    const value = params.get(name);
    if (value !== null) requested.set(name, value);
    params.delete(name);
  }
  const map = requested.get('m') ?? requested.get('map');
  if ((map && map !== 'r' && map !== 'regular-main-branch') || requested.has('se') ||
      requested.has('seed') || requested.has('ds')) {
    try { sessionStorage.setItem(resumeKey, requested.toString()); } catch { /* optional */ }
    for (const name of ['poi', 'pid', 'targetPoiId', 'spawn']) params.delete(name);
  }
  params.delete('sr');
  params.delete('seedReport');
  params.set('m', 'r');
  return true;
}

function resumeMap(url: URL) {
  const params = url.searchParams;
  params.delete('m');
  try {
    const requested = new URLSearchParams(sessionStorage.getItem(resumeKey) ?? '');
    sessionStorage.removeItem(resumeKey);
    for (const name of mapKeys) {
      const value = requested.get(name);
      if (value !== null) params.set(name, value);
    }
  } catch { /* The default destination is today's Daily. */ }
  if (!params.has('m') && !params.has('map')) params.set('m', 'dy');
}

export function initStartMapToggle(toggle: HTMLInputElement | null, beforeChange?: () => void,
  reload = () => window.location.reload()) {
  if (!toggle) return;
  toggle.checked = classicFirst();
  toggle.addEventListener('change', () => {
    try {
      if (toggle.checked) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch {
      toggle.checked = classicFirst();
      toggle.disabled = true;
      return;
    }
    beforeChange?.();
    const url = new URL(window.location.href);
    if (toggle.checked) applyClassicLock(url);
    else resumeMap(url);
    history.replaceState(history.state, '', url);
    reload();
  });
}
