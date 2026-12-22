import { Drawer, Menu } from './bootstrap';
import i18next from './i18n';
import { createReleaseNotes, type Release } from './release-notes';

const features = {
  creatureSprites: { title: 'changelog.creatureSpritesTitle', note: 'changelog.creatureSprites' },
  weatherBuildup: { title: 'changelog.weatherBuildupTitle', note: 'changelog.weatherBuildup' },
  weather: { title: 'changelog.weatherTitle', note: 'changelog.weather' },
  modeSkies: { title: 'changelog.modeSkiesTitle', note: 'changelog.modeSkies' },
  downloads: { title: 'changelog.downloadsTitle', note: 'changelog.downloads' },
  regularSky: { title: 'changelog.skyTitle', note: 'changelog.sky' },
};

export const MAP_RELEASES: readonly Release<keyof typeof features>[] = [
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
  // Opening the map must leave it interactive, including on a fresh private visit.
  // Advertise unread releases in the menu. Only an explicit click opens the dialog.
  refreshBadge();
  more.addEventListener('show.bs.menu', refreshBadge);
  const show = (trigger: HTMLElement) => { void changelog.show(trigger).then(refreshBadge); };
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
  return changelog;
}
