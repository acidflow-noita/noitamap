// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://dynamic-map.noitamap.com/guess/"}
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createGuessrChangelog, GUESSR_RELEASES } from '../src/guessr/changelog';
import { createMapChangelog, initializeMapChangelog, MAP_RELEASES } from '../src/map-changelog';
import { guessrFeatures } from '../src/guessr/release-features';
import { initializeGuessrTranslations } from '../src/guessr/i18n';
import i18next, { SUPPORTED_LANGUAGES } from '../src/i18n';
import german from '../src/locales/de/translation.json';
import germanGuessr from '../src/guessr/locales/de.json';

vi.mock('bootstrap/js/dist/dialog.js', () => ({ default: class {
  constructor(private element: HTMLDialogElement) {}
  async show() {
    if (!this.element.dispatchEvent(new Event('show.bs.dialog', { cancelable: true, bubbles: true }))) return;
    this.element.open = true;
    await Promise.resolve();
    this.element.dispatchEvent(new Event('shown.bs.dialog', { bubbles: true }));
  }
  async hide() {
    this.element.open = false;
    this.element.dispatchEvent(new Event('hidden.bs.dialog', { bubbles: true }));
  }
  dispose() { this.element.open = false; }
} }));

const hideDrawer = vi.hoisted(() => vi.fn());
vi.mock('../src/bootstrap', () => ({
  Drawer: { getOrCreateInstance: () => ({ hide: hideDrawer }) },
  Menu: { getInstance: () => null },
}));

const controllers: ReturnType<typeof createGuessrChangelog>[] = [];
function create(releases = GUESSR_RELEASES) {
  const controller = createGuessrChangelog(releases);
  controllers.push(controller);
  return controller;
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const dialog = () => document.querySelector<HTMLDialogElement>('dialog.release-notes');
const unread = () => [...document.querySelectorAll<HTMLTimeElement>('.dialog-body > .release-group time')].map(time => time.dateTime);
const archive = () => dialog()!.querySelector<HTMLDetailsElement>('details')!;
const legacy = (date: string) => localStorage.setItem('noitamap-guessr-changelog-seen', date);
const localNoon = (day: number) => new Date(2026, 11, day, 12);

beforeEach(async () => {
  history.replaceState(null, '', '/guess/');
  for (const kind of ['localStorage', 'sessionStorage']) {
    const values = new Map<string, string>();
    vi.stubGlobal(kind, { getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key), clear: () => values.clear() });
  }
  await initializeGuessrTranslations();
  i18next.addResourceBundle('de', 'translation', german);
  await i18next.changeLanguage('en');
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.stubGlobal('fetch', vi.fn(() => { throw Error('Updates must not request game data'); }));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.setSystemTime(localNoon(2));
});
afterEach(async () => {
  controllers.splice(0).forEach(controller => controller.destroy());
  document.body.replaceChildren();
  vi.useRealTimers(); vi.restoreAllMocks();
  await i18next.changeLanguage('en');
  vi.unstubAllGlobals();
});

it('opens with just the latest announcement for a first visitor, then stays quiet on later days', async () => {
  const first = create();
  await flush(); expect(dialog()).toBeNull();
  first.setSafe(true); await flush();
  expect(unread()).toEqual([GUESSR_RELEASES[0].id]);
  expect(archive().open).toBe(false);
  expect(archive().querySelectorAll('time')).toHaveLength(GUESSR_RELEASES.length - 1);
  first.destroy(); sessionStorage.clear();
  vi.setSystemTime(localNoon(3));
  const nextDay = create(); nextDay.setSafe(true); await flush();
  expect(dialog()).toBeNull();
  await nextDay.show();
  expect(unread()).toEqual([]);
  expect(dialog()?.textContent).toContain('You’ve seen all updates.');
  expect(archive().open).toBe(false);
  expect(archive().querySelectorAll('time')).toHaveLength(GUESSR_RELEASES.length);
  expect(fetch).not.toHaveBeenCalled();
});

it('honors the daily limit across tabs and browser restarts without consuming new releases', async () => {
  const first = create(GUESSR_RELEASES.filter(r => r.id <= '2026-11-15'));
  first.setSafe(true); await flush(); first.destroy(); sessionStorage.clear();
  const newerBuild = create(); newerBuild.setSafe(true); await flush(); expect(dialog()).toBeNull();
  vi.setSystemTime(localNoon(3));
  window.dispatchEvent(new Event('pageshow')); await flush();
  expect(unread()).toEqual(['2026-12-13', '2026-11-29', '2026-11-27']);
  expect(archive().textContent).toContain('Invite someone to play 1v1');
  expect(archive().textContent).not.toContain('Round replays');
});

it('recalls the highlights when reopened and can show new changes manually on the same day', async () => {
  legacy('2026-11-14');
  const first = create(GUESSR_RELEASES.filter(r => r.id <= '2026-11-27'));
  first.setSafe(true); await flush();
  expect(unread()).toEqual(['2026-11-27', '2026-11-15']);
  first.setSafe(false); await first.show();
  expect(unread()).toEqual(['2026-11-27', '2026-11-15']);
  first.destroy();
  const next = create(); next.setSafe(true); await flush(); expect(dialog()).toBeNull();
  await next.show();
  expect(unread()).toEqual(['2026-12-13', '2026-11-29']);
});

it('distinguishes two announcements on the same release date and ignores old deployed bundles', async () => {
  const newer = [{ id: GUESSR_RELEASES[0].id + '.01', features: ['replays'] }, ...GUESSR_RELEASES] satisfies typeof GUESSR_RELEASES;
  const first = create(); first.setSafe(true); await flush(); first.destroy();
  const next = create(newer); next.setSafe(true); await flush(); expect(dialog()).toBeNull();
  vi.setSystemTime(localNoon(3)); document.dispatchEvent(new Event('visibilitychange')); await flush();
  expect([...dialog()!.querySelectorAll('.dialog-body > .release-group')]).toHaveLength(1);
  next.destroy();
  const older = create(); older.setSafe(true); await flush(); expect(dialog()).toBeNull();
  await older.show(); expect(unread()).toEqual([]); older.destroy();
  vi.setSystemTime(localNoon(4)); const newest = create(newer); newest.setSafe(true); await flush(); expect(dialog()).toBeNull();
});

it('migrates the old tab guard once and resumes the next day, including in a long-lived tab', async () => {
  legacy('2026-11-28-round-maps'); sessionStorage.setItem('noitamap-guessr-changelog-shown', '1');
  const current = create(); current.setSafe(true); await flush(); expect(dialog()).toBeNull();
  vi.setSystemTime(localNoon(3)); document.dispatchEvent(new Event('visibilitychange')); await flush();
  expect(unread()).toEqual(['2026-12-13', '2026-11-29']);
});

it('only announces the two replay speeds to returning players and translates the open announcement', async () => {
  legacy('2026-12-03');
  const c = create(); c.setSafe(true); await flush();
  expect(unread()).toEqual(['2026-12-13']);
  const group = dialog()!.querySelector('.dialog-body > .release-group')!;
  expect(group.querySelectorAll('.release-feature')).toHaveLength(1);
  expect(group.textContent).toContain(guessrFeatures.realtimeReplay.title);
  expect(group.textContent).toContain(guessrFeatures.realtimeReplay.note);
  expect(group.querySelector('figure')).toBeNull();
  await i18next.changeLanguage('de');
  expect(group.textContent).toContain(germanGuessr[guessrFeatures.realtimeReplay.title]);
  expect(group.textContent).toContain(germanGuessr[guessrFeatures.realtimeReplay.note]);
  expect(group.textContent).not.toContain(guessrFeatures.realtimeReplay.note);
});

it.each(['/guess/stream/wuote/', '/guess/stream/', '/guess/daily/', '/guess/pvp/', '/guess/wuote/', '/guess/results/2e7f4b1a-8698-40de-839f-f420a945939e/'])('keeps %s available for play and permits a manual opening', async path => {
  history.replaceState(null, '', path);
  const controller = create(); controller.setSafe(true); await flush();
  expect(dialog()).toBeNull();
  const trigger = document.createElement('button'); document.body.append(trigger);
  await controller.show(trigger); expect(dialog()?.open).toBe(true);
});

it('waits for a visible, safe page and other dialogs, then dismisses when play begins', async () => {
  const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const other = document.createElement('dialog'); other.open = true; document.body.append(other);
  const c = create(); c.setSafe(true); await flush(); expect(dialog()).toBeNull();
  hidden.mockReturnValue('visible'); document.dispatchEvent(new Event('visibilitychange')); await flush(); expect(dialog()).toBeNull();
  other.open = false; other.dispatchEvent(new Event('hidden.bs.dialog', { bubbles: true }));
  await flush(); expect(dialog()?.open).toBe(true);
  c.setSafe(false); await flush(); expect(dialog()).toBeNull();
  c.setSafe(true); await flush(); expect(dialog()).toBeNull();
});

it('does not count a prevented opening or a route change during opening as read', async () => {
  document.addEventListener('show.bs.dialog', event => event.preventDefault(), { once: true });
  const c = create(); c.setSafe(true); await flush(); expect(dialog()).toBeNull();
  document.addEventListener('show.bs.dialog', () => history.replaceState(null, '', '/guess/wuote/'), { once: true });
  document.dispatchEvent(new Event('visibilitychange')); await flush(); expect(dialog()).toBeNull();
  history.replaceState(null, '', '/guess/');
  document.dispatchEvent(new Event('visibilitychange')); await flush(); expect(dialog()?.open).toBe(true);
});

it('works with blocked storage without repeating in the current page', async () => {
  for (const storage of [localStorage, sessionStorage]) {
    vi.spyOn(storage, 'getItem').mockImplementation(() => { throw Error('blocked'); });
    vi.spyOn(storage, 'setItem').mockImplementation(() => { throw Error('blocked'); });
  }
  const c = create(); c.setSafe(true); await flush(); expect(dialog()?.open).toBe(true);
  c.setSafe(false); c.setSafe(true); await flush(); expect(dialog()).toBeNull();
});

it('keeps separate read histories and applies the same grouping to map releases', async () => {
  const old = createMapChangelog(MAP_RELEASES.slice(3)); controllers.push(old);
  old.setSafe(true); await flush(); old.destroy();
  const g = create(); g.setSafe(true); await flush(); expect(unread()).toEqual([GUESSR_RELEASES[0].id]); g.destroy();
  vi.setSystemTime(localNoon(3));
  const map = createMapChangelog(); controllers.push(map); map.setSafe(true); await flush();
  expect(unread()).toEqual(MAP_RELEASES.slice(0, 3).map(release => release.id.split('.')[0]));
  expect(archive().textContent).toContain('Map downloads');
  expect(archive().querySelector('.badge')).toBeNull();
  await i18next.changeLanguage('de');
  expect(dialog()?.textContent).toContain(german.changelog.modeSkies);
  expect(dialog()?.textContent).toContain(german.changelog.weatherBuildup);
  expect(dialog()?.textContent).toContain(german.changelog.creatureSprites);
  expect(dialog()?.textContent).toContain(german.changelog.spellPlacement);
  expect(archive().textContent).toContain(german.changelog.sky);
});

it.each([
  ['map', '2026-12-05.01', () => createMapChangelog(MAP_RELEASES.filter(r => r.id < '2026-12-05.01')), 'Snow buildup and rain puddles'],
  ['guessr', '2026-12-03', () => createGuessrChangelog(GUESSR_RELEASES.filter(r => r.id < '2026-12-03')), 'Leaderboards'],
] as const)('preserves the %s read history when a minor update is removed', async (name, through, make, feature) => {
  const key = 'noitamap-' + name + '-changelog-history';
  const saved = JSON.stringify({ through, day: '2026-12-05', before: '2026-11-15' });
  localStorage.setItem(key, saved);
  vi.setSystemTime(localNoon(6));
  const controller = make(); controllers.push(controller);
  controller.setSafe(true); await flush();
  expect(dialog()).toBeNull();
  await controller.show();
  expect(unread()).toEqual([]);
  expect(archive().textContent).toContain(feature);
  expect(archive().textContent).not.toMatch(/close button|rounded corners|rank column/i);
  expect(localStorage.getItem(key)).toBe(saved);
});

it('allows a manual visit through More before the map is ready', async () => {
  const page = new DOMParser().parseFromString(readFileSync(resolve(__dirname, '../index.html'), 'utf8'), 'text/html');
  document.body.append(document.importNode(page.querySelector('#more-menu')!, true));
  const c = initializeMapChangelog()!; controllers.push(c);
  window.dispatchEvent(new Event('pageshow'));
  document.dispatchEvent(new Event('visibilitychange'));
  await flush();
  expect(dialog()).toBeNull();
  const badge = document.querySelector<HTMLElement>('#map-changelog-button [data-unread]')!;
  expect(badge.hidden).toBe(false);
  document.getElementById('map-changelog-button')!.click(); await flush();
  expect(dialog()?.open).toBe(true);
  expect(unread()).toEqual(['2026-12-25']);
  const placement = dialog()!.querySelector('[data-new-feature="spellPlacement"]')?.closest('.release-feature');
  expect(placement?.querySelector('h3 span')?.textContent).toBe('Spell placement and Holy Mountains');
  expect(placement?.querySelector('p')?.textContent).toContain('nicknames like “Door Boss”');
  expect(archive().textContent).toContain('Creature sprites');
  expect(badge.hidden).toBe(true);
  c.setMapReady(true);
  await flush();
  expect(document.querySelectorAll('dialog.release-notes')).toHaveLength(1);
});

it('opens the same modal only after a successful map is idle and cancels a superseded opening', async () => {
  const page = new DOMParser().parseFromString(readFileSync(resolve(__dirname, '../index.html'), 'utf8'), 'text/html');
  document.body.append(document.importNode(page.querySelector('#more-menu')!, true));
  const c = initializeMapChangelog()!; controllers.push(c);
  await vi.advanceTimersByTimeAsync(5000);
  expect(dialog()).toBeNull();
  c.setMapReady(true);
  c.setMapReady(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(dialog()).toBeNull();
  expect(c.hasUnread()).toBe(true);
  const input = document.createElement('input');
  document.body.append(input);
  input.focus();
  c.setMapReady(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(document.activeElement).toBe(input);
  expect(dialog()).toBeNull();
  input.blur();
  await vi.advanceTimersByTimeAsync(250);
  document.dispatchEvent(new Event('wheel'));
  await vi.advanceTimersByTimeAsync(250);
  expect(dialog()).toBeNull();
  await vi.advanceTimersByTimeAsync(100);
  expect(dialog()?.open).toBe(true);
  expect(unread()).toEqual([MAP_RELEASES[0].id]);
  expect(c.hasUnread()).toBe(false);
  c.setMapReady(false);
  c.setMapReady(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(dialog()).toBeNull();
});

it('defers the map release in a hidden tab and behind the mobile drawer', async () => {
  const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  const page = new DOMParser().parseFromString(readFileSync(resolve(__dirname, '../index.html'), 'utf8'), 'text/html');
  document.body.append(document.importNode(page.querySelector('.mapNavbar')!, true));
  const c = initializeMapChangelog()!; controllers.push(c);
  c.setMapReady(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(dialog()).toBeNull();
  const drawer = document.querySelector<HTMLDialogElement>('dialog.drawer')!;
  drawer.open = true;
  hidden.mockReturnValue('visible'); document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(500);
  expect(dialog()).toBeNull();
  drawer.open = false;
  drawer.dispatchEvent(new Event('hidden.bs.drawer', { bubbles: true }));
  await vi.advanceTimersByTimeAsync(500);
  expect(dialog()?.open).toBe(true);
});

it('opens from the map’s mobile overflow menu after the navbar closes and returns focus to its toggle', async () => {
  const page = new DOMParser().parseFromString(readFileSync(resolve(__dirname, '../index.html'), 'utf8'), 'text/html');
  document.body.append(document.importNode(page.querySelector('.mapNavbar')!, true));
  const entry = document.querySelector<HTMLButtonElement>('#more-menu .menu #map-changelog-button')!;
  const toggle = document.querySelector<HTMLButtonElement>('[data-bs-target="#collapsibleMapMenu"]')!;
  const drawer = entry.closest<HTMLDialogElement>('dialog.drawer')!;
  drawer.open = true;
  const c = initializeMapChangelog()!; controllers.push(c);
  await flush(); expect(dialog()).toBeNull();
  entry.click(); expect(hideDrawer).toHaveBeenCalledOnce(); expect(dialog()).toBeNull();
  drawer.dispatchEvent(new Event('shown.bs.drawer'));
  expect(hideDrawer).toHaveBeenCalledTimes(2);
  drawer.open = false; drawer.dispatchEvent(new Event('hidden.bs.drawer', { bubbles: true }));
  await flush(); expect(dialog()?.open).toBe(true);
  c.setSafe(false); await flush(); expect(document.activeElement).toBe(toggle);
});

it('opens only one notice when two fresh tabs arrive together', async () => {
  let last = Promise.resolve();
  const request = vi.fn((_key: string, work: () => Promise<void>) => (last = last.then(work)));
  vi.stubGlobal('navigator', { locks: { request } });
  const one = create(), two = create();
  one.setSafe(true); two.setSafe(true); await flush(); await last;
  expect(request).toHaveBeenCalledTimes(2);
  expect(document.querySelectorAll('dialog.release-notes[open]')).toHaveLength(1);
  one.destroy(); two.destroy();
  const later = create(); later.setSafe(true); await flush(); expect(dialog()).toBeNull();
});

it('badges unread features, translates dates and text in place, and restores focus to its trigger', async () => {
  legacy('2026-11-23');
  const c = create(); const trigger = document.createElement('button'); document.body.append(trigger);
  await c.show(trigger);
  const element = dialog()!;
  const badges = [...element.querySelectorAll<HTMLElement>('.badge.theme-success')];
  expect(badges.map(b => b.dataset.newFeature)).toEqual(GUESSR_RELEASES.filter(r => r.id > '2026-11-23').flatMap(r => r.features ?? []));
  expect(badges.every(b => b.textContent === 'New')).toBe(true);
  expect(archive().querySelector('.badge')).toBeNull();
  await i18next.changeLanguage('de');
  expect(dialog()).toBe(element); expect(element.querySelector('h1')?.textContent).toBe(german.changelog.title);
  expect(element.querySelector('time')?.textContent).toMatch(/Dezember/);
  expect(element.querySelector('.btn-close')?.getAttribute('aria-label')).toBe('Schließen');
  expect(badges.every(b => b.textContent === 'Neu')).toBe(true);
  const leaderboard = element.querySelector('[data-new-feature="leaderboards"]')?.closest('.release-feature');
  expect(leaderboard?.querySelector('p')?.textContent).toBe(germanGuessr[guessrFeatures.leaderboards.note]);
  expect(archive().textContent).toContain(germanGuessr['Chat vs Streamer']);
  expect(element.textContent).not.toContain('{{');
  c.setSafe(false); await flush(); expect(document.activeElement).toBe(trigger);
});

it.each([true, false])('respects motion preference (%s) and only loads archived replay media on expansion', async normal => {
  vi.stubGlobal('matchMedia', () => ({ matches: normal }));
  const c = create(); c.setSafe(true); await flush();
  const more = archive(); expect(more.querySelector('figure')).toBeNull();
  more.open = true; more.dispatchEvent(new Event('toggle'));
  const image = more.querySelector<HTMLImageElement>('figure img')!;
  const toggle = more.querySelector<HTMLButtonElement>('figure button')!;
  expect(image.src.endsWith(normal ? '.gif' : '.webp')).toBe(true);
  toggle.click(); expect(image.src.endsWith(normal ? '.webp' : '.gif')).toBe(true);
  more.open = false; more.dispatchEvent(new Event('toggle')); expect(more.querySelector('figure')).toBeNull();
});

it('keeps every release, including archived content, translated in all supported languages', () => {
  const root = resolve(__dirname, '..');
  for (const catalog of [GUESSR_RELEASES, MAP_RELEASES]) {
    const ids = catalog.map(r => r.id);
    expect(ids).toEqual([...new Set(ids)].sort().reverse());
  }
  const english = JSON.parse(readFileSync(resolve(root,'src/locales/en/translation.json'),'utf8')).changelog;
  const notes = GUESSR_RELEASES.flatMap(r => r.notes ?? []).filter(key => !key.startsWith('changelog.'));
  const features = Object.values(guessrFeatures).flatMap(f => [f.title, f.note]);
  const authorWords: Record<string, string> = {
    en: 'I|we|me|my|ours?|us', br: 'eu|nós|nosso|nossa|corrigimos|atualizamos|removemos',
    cs: 'jsem|jsme|náš|naše', de: 'ich|wir|unser|unsere',
    es: 'yo|nosotros|nosotras|hemos|añadimos|corregimos|eliminamos',
    fi: 'minä|me|lisäsimme|korjasimme|poistimme', fr: 'je|j’|nous|notre|nos',
    id: 'aku|saya|kami|kita', it: 'io|noi|abbiamo|nostro|nostra',
    nl: 'ik|wij|we|onze', pl: 'nasz|nasze|dodaliśmy|usunęliśmy|poprawiliśmy',
    ru: 'я|мы|наш|наша|наши|убрали|исправили|добавили', sv: 'jag|vi|vår|våra',
    uk: 'ми|наш|наша|наші|додали|виправили|прибрали',
  };
  for (const lang of Object.keys(SUPPORTED_LANGUAGES)) {
    const map = JSON.parse(readFileSync(resolve(root,`src/locales/${lang}/translation.json`),'utf8')).changelog;
    const published = JSON.parse(readFileSync(resolve(root,`public/locales/${lang}/translation.json`),'utf8')).changelog;
    expect(published, lang).toEqual(map);
    const guessr = JSON.parse(readFileSync(resolve(root,`src/guessr/locales/${lang}.json`),'utf8'));
    const author = lang === 'zh' ? /我们|我們|我方/ : lang === 'ja' ? /私たち|私達|我々/ :
      new RegExp(`(?<![\\p{L}’'])(?:${authorWords[lang]})(?![\\p{L}’'])`, 'iu');
    for (const text of [...Object.values(map), ...[...notes, ...features].map(key => guessr[key])])
      expect(String(text), lang).not.toMatch(author);
    for (const key of Object.keys(english)) {
      expect(map[key], lang + ' ' + key).toBeTruthy();
      if (lang !== 'en') expect(map[key]).not.toBe(english[key]);
    }
    for (const key of [...notes, ...features]) {
      expect(guessr[key], lang + ' ' + key).toBeTruthy();
      if (lang !== 'en') expect(guessr[key]).not.toBe(key);
    }
  }
});
