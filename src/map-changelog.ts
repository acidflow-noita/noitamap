import { Drawer, Menu } from './bootstrap';
import i18next from './i18n';
import { createReleaseNotes, type Release } from './release-notes';

const features = {
  weather: { title: 'changelog.weatherTitle', note: 'changelog.weather' },
  modeSkies: { title: 'changelog.modeSkiesTitle', note: 'changelog.modeSkies' },
  downloads: { title: 'changelog.downloadsTitle', note: 'changelog.downloads' },
  releaseHistory: { title: 'changelog.sinceLastVisit', note: 'changelog.history' },
  regularSky: { title: 'changelog.skyTitle', note: 'changelog.sky' },
  pools: { title: 'changelog.poolsTitle', note: 'changelog.pools' },
};

export const MAP_RELEASES: readonly Release<keyof typeof features>[] = [
  { id: '2026-12-05.01', notes: ['changelog.reportSpacing'] },
  { id: '2026-12-05', notes: ['changelog.weatherBuildup'] },
  { id: '2026-12-03.02', notes: ['changelog.mountainRidges'] },
  { id: '2026-12-03.01', notes: ['changelog.mapGroups'] },
  { id: '2026-12-03', features: ['weather'], notes: ['changelog.mobileOpening', 'changelog.skySwitch'] },
  { id: '2026-12-02.02', features: ['modeSkies'] },
  { id: '2026-12-02.01', features: ['downloads'], notes: ['changelog.reusableDaily'] },
  { id: '2026-12-02', features: ['releaseHistory', 'regularSky'], notes: ['changelog.orb', 'changelog.exits'] },
  { id: '2026-12-01', features: ['pools'], notes: ['changelog.mines'] },
  { id: '2026-11-30', notes: ['changelog.elevator'] },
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
  entry.addEventListener('click', () => {
    void Menu.getInstance(more)?.hide();
    const drawer = entry.closest<HTMLDialogElement>('dialog.drawer[open]');
    if (!drawer) { void changelog.show(more); return; }
    const navbarToggle = document.querySelector<HTMLElement>('[data-bs-target="#collapsibleMapMenu"]');
    const hideDrawer = () => { void Drawer.getOrCreateInstance(drawer).hide(); };
    // Bootstrap ignores hide() while the mobile navbar is still opening.
    drawer.addEventListener('shown.bs.drawer', hideDrawer, { once: true });
    drawer.addEventListener('hidden.bs.drawer', () => {
      drawer.removeEventListener('shown.bs.drawer', hideDrawer);
      void changelog.show(navbarToggle ?? more);
    }, { once: true });
    hideDrawer();
  });
  changelog.setSafe(true);
  return changelog;
}
