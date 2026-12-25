import { Drawer, Menu } from './bootstrap';
import i18next from './i18n';
import { createReleaseNotes, type Release } from './release-notes';

const features = {
  spellPlacement: { title: 'changelog.spellPlacementTitle', note: 'changelog.spellPlacement' },
  creatureSprites: { title: 'changelog.creatureSpritesTitle', note: 'changelog.creatureSprites' },
  weatherBuildup: { title: 'changelog.weatherBuildupTitle', note: 'changelog.weatherBuildup' },
  weather: { title: 'changelog.weatherTitle', note: 'changelog.weather' },
  modeSkies: { title: 'changelog.modeSkiesTitle', note: 'changelog.modeSkies' },
  downloads: { title: 'changelog.downloadsTitle', note: 'changelog.downloads' },
  regularSky: { title: 'changelog.skyTitle', note: 'changelog.sky' },
};

export const MAP_RELEASES: readonly Release<keyof typeof features>[] = [
  { id: '2026-12-25', features: ['spellPlacement'] },
  { id: '2026-12-22', features: ['creatureSprites'] },
  { id: '2026-12-05', features: ['weatherBuildup'] },
  { id: '2026-12-03', features: ['weather'] },
  { id: '2026-12-02.02', features: ['modeSkies'] },
  { id: '2026-12-02.01', features: ['downloads'] },
  { id: '2026-12-02', features: ['regularSky'] },
];

export function createMapChangelog(releases = MAP_RELEASES) {
  return createReleaseNotes({
    prefix: 'noitamap-map-changelog',
    releases, features,
    translate: key => i18next.t(key),
  });
}

export function initializeMapChangelog() {
  const entry = document.getElementById('map-changelog-button');
  const more = document.getElementById('moreMenuButton');
  if (!entry || !more) return;
  const changelog = createMapChangelog();
  const badge = entry.querySelector<HTMLElement>('[data-unread]');
  const refreshBadge = () => { if (badge) badge.hidden = !changelog.hasUnread(); };
  // Keep the menu available during startup. Only automatic opening needs
  // to wait for a usable map and a pause in navigation or editing.
  let pending: AbortController | undefined;
  function setMapReady(ready: boolean) {
    pending?.abort();
    if (!ready) { changelog.setSafe(false); return; }
    if (!changelog.hasUnread()) return;
    const wait = pending = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (document.visibilityState === 'hidden' || document.querySelector(
          'dialog[open], .menu.show, input:focus, textarea:focus, [contenteditable]:focus, #osContainer :active',
        )) return;
        wait.abort();
        changelog.setSafe(true);
      }, 350);
    };
    for (const event of ['wheel', 'pointerup', 'pointercancel', 'keydown', 'focusout', 'hidden.bs.menu',
      'hidden.bs.drawer', 'hidden.bs.dialog', 'close', 'visibilitychange']) {
      document.addEventListener(event, schedule, { capture: true, passive: true, signal: wait.signal });
    }
    wait.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    schedule();
  }
  refreshBadge();
  more.addEventListener('show.bs.menu', refreshBadge);
  const show = (trigger: HTMLElement) => {
    pending?.abort();
    void changelog.show(trigger).then(refreshBadge);
  };
  entry.addEventListener('click', () => {
    void Menu.getInstance(more)?.hide();
    const drawer = entry.closest<HTMLDialogElement>('dialog.drawer[open]');
    if (!drawer) { show(more); return; }
    const navbarToggle = document.querySelector<HTMLElement>('[data-bs-target="#collapsibleMapMenu"]');
    const hideDrawer = () => { void Drawer.getOrCreateInstance(drawer).hide(); };
    // Bootstrap ignores hide() while the mobile navbar is still opening.
    drawer.addEventListener('shown.bs.drawer', hideDrawer, { once: true });
    drawer.addEventListener('hidden.bs.drawer', () => {
      drawer.removeEventListener('shown.bs.drawer', hideDrawer);
      show(navbarToggle ?? more);
    }, { once: true });
    hideDrawer();
  });
  return { ...changelog, setMapReady, destroy() { pending?.abort(); changelog.destroy(); } };
}
