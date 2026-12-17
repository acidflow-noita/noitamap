const key = 'noitamap-classic-first';

export function classicFirst() {
  try { return localStorage.getItem(key) === '1'; }
  catch { return false; }
}

/** Never override a shared map, a Daily link or a handoff from the mod. */
export function openClassicByDefault(search: string) {
  for (const name of new URLSearchParams(search).keys()) {
    if (name !== 'lng' && !name.startsWith('utm_')) return false;
  }
  return classicFirst();
}

export function initStartMapToggle(toggle: HTMLInputElement | null) {
  if (!toggle) return;
  toggle.checked = classicFirst();
  toggle.addEventListener('change', () => {
    try {
      if (toggle.checked) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch {
      toggle.checked = classicFirst();
      toggle.disabled = true;
    }
  });
}
