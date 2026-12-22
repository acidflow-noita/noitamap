// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { transpileModule, ScriptTarget } from 'typescript';

const translations = vi.hoisted(() => ({ language: 'en', t: (key: string) => `${translations.language}:${key}` }));
vi.mock('../src/i18n', () => ({ default: translations }));
import { createMapLinks, prepareMapMenu, createMapSelectorRenderer, refreshBadgePopovers, refreshMapSelectorDate, updateMapLinkTranslations } from '../src/nav';
import { isDynamicMap } from "../src/data_sources/tile_data";
import { getAllMapDefinitions } from '../src/data_sources/map_definitions';

class Popover {
  static instances = new Map<Element, Popover>();
  static created = 0;
  static getInstance(element: Element) { return this.instances.get(element); }
  constructor(private element: Element) { Popover.created++; Popover.instances.set(element, this); }
  dispose() { Popover.instances.delete(this.element); }
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-09-24T12:00:00Z'));
  translations.language = 'en'; Popover.instances.clear(); Popover.created = 0;
  vi.stubGlobal('bootstrap', { Popover });
  document.body.innerHTML = '<button id="selector"></button><div id="navLinksList"></div>';
});
afterEach(() => { document.body.replaceChildren(); Popover.instances.clear(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('map navigation UI during camera movement', () => {
  it('builds the hidden menu once, with the current map and language at first open', () => {
    const button = document.querySelector<HTMLButtonElement>('#selector')!;
    let current = 'dynamic-main-branch';
    const menu = prepareMapMenu(button, () => current);
    translations.language = 'ru';
    current = 'nightmare-main-branch';
    updateMapLinkTranslations();
    expect(menu.childElementCount).toBe(0);
    expect(Popover.instances.size).toBe(0);
    button.dispatchEvent(new Event('show.bs.menu'));
    const active = menu.querySelector('.active[aria-current="page"]');
    expect(active?.getAttribute('data-map-key')).toBe(current);
    expect(menu.querySelector('h2')?.textContent).toBe('ru:maps.groups.dynamic');
    expect(Popover.instances.size).toBeGreaterThan(0);
    button.dispatchEvent(new Event('show.bs.menu'));
    expect(menu.querySelector('.active')).toBe(active);
  });
  it('retains selector badges and registrations across repeated renders of the same map', () => {
    const root = document.getElementById('selector')!, render = createMapSelectorRenderer(root);
    render('dynamic-main-branch');
    const nodes = [...root.children], registrations = Popover.created;
    for (let frame = 0; frame < 180; frame++) render('dynamic-main-branch');
    expect([...root.children]).toEqual(nodes);
    expect(Popover.created).toBe(registrations);
    expect(Popover.instances.size).toBe(registrations);
  });

  it('disposes old badges when map, language, daily date or metadata actually changes', () => {
    const root = document.getElementById('selector')!, render = createMapSelectorRenderer(root);
    const checkReplacement = (change: () => void) => {
      const old = [...root.querySelectorAll('[data-noitamap-popover]')];
      change();
      expect(old.every(node => !Popover.getInstance(node))).toBe(true);
      expect(Popover.instances.size).toBe(root.querySelectorAll('[data-noitamap-popover]').length);
      expect([...Popover.instances.keys()].every(node => node.isConnected)).toBe(true);
    };
    render('dynamic-main-branch');
    checkReplacement(() => { translations.language = 'ru'; render('dynamic-main-branch'); });
    checkReplacement(() => { vi.setSystemTime(new Date('2026-09-25T12:00:00Z')); render('dynamic-main-branch'); });
    const definition = getAllMapDefinitions().find(([key]) => key === 'dynamic-main-branch')![1];
    const label = definition.badges[0].label;
    try {
      checkReplacement(() => { definition.badges[0].label = `${label} changed`; render('dynamic-main-branch'); });
    } finally { definition.badges[0].label = label; }
    checkReplacement(() => render(getAllMapDefinitions().find(([key]) => key !== 'dynamic-main-branch')![0]));
  });

  it('disposes removed dropdown badges on translation and menu reconstruction', () => {
    const links = createMapLinks(); refreshBadgePopovers(links);
    const count = Popover.instances.size;
    for (const language of ['ru', 'en', 'ru']) {
      translations.language = language; updateMapLinkTranslations();
      expect(Popover.instances.size).toBe(count);
      expect([...Popover.instances.keys()].every(node => node.isConnected)).toBe(true);
    }
    createMapLinks(); expect(Popover.instances.size).toBe(0);
  });

  it('puts Dynamic NG+ second and Dynamic Nightmare third with the same Magic badge as the Daily', () => {
    const menu = createMapLinks();
    const links = [...menu.querySelectorAll<HTMLAnchorElement>('[data-map-key]')].slice(0, 3);
    expect(links.map(link => link.dataset.mapKey)).toEqual([
      'dynamic-main-branch', 'new-game-plus-dynamic-main-branch', 'nightmare-dynamic-main-branch',
    ]);
    for (const link of links) expect(link.querySelector('.badge.theme-primary .bi-magic')).not.toBeNull();
  });

  it('keeps every map directly reachable under its translated group heading', () => {
    const sections: Record<string, string[]> = {};
    let maps: string[] = [];
    const menu = createMapLinks('ups-main');
    for (const child of menu.children) {
      if (child instanceof HTMLHeadingElement) {
        const key = child.dataset.i18n!;
        expect(child.textContent).toBe('en:' + key);
        maps = sections[key] = [];
      } else if (child instanceof HTMLAnchorElement) {
        maps.push(child.dataset.mapKey!);
      }
    }
    expect(Object.keys(sections)).toEqual(['maps.groups.dynamic', 'maps.groups.classic', 'maps.groups.mods', 'maps.groups.special']);
    expect(sections['maps.groups.dynamic']).toEqual(['dynamic-main-branch', 'new-game-plus-dynamic-main-branch', 'nightmare-dynamic-main-branch']);
    expect(sections['maps.groups.classic']).toEqual(['regular-main-branch', 'new-game-plus-main-branch', 'nightmare-main-branch']);
    expect(sections['maps.groups.mods']).toContain('apotheosis-new-game-plus');
    expect(sections['maps.groups.special']).toContain('ups-main');
    expect(Object.values(sections).flat().sort()).toEqual(getAllMapDefinitions().map(([key]) => key).sort());
    translations.language = 'ru'; updateMapLinkTranslations();
    expect(menu.querySelector('.active[aria-current="page"]')?.getAttribute('data-map-key')).toBe('ups-main');
  });

  it.each(['dynamic-main-branch', 'new-game-plus-dynamic-main-branch', 'nightmare-dynamic-main-branch'])('refreshes the date for %s at UTC midnight without a camera or map event', (map) => {
    vi.setSystemTime(new Date('2026-09-24T23:59:59.950Z'));
    const root = document.getElementById('selector')!, render = createMapSelectorRenderer(root);
    const menu = createMapLinks();
    render(map);
    const oldBadge = root.lastElementChild!;
    expect(oldBadge.getAttribute('data-bs-title')).toBe('Sep 24, 2026');
    const refresh = vi.fn(() => { render(map); updateMapLinkTranslations(); });
    const dispose = refreshMapSelectorDate(refresh);
    vi.advanceTimersByTime(49);
    expect(root.lastElementChild).toBe(oldBadge);
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledOnce();
    expect(root.lastElementChild).not.toBe(oldBadge);
    expect(root.lastElementChild!.getAttribute('data-bs-title')).toBe('Sep 25, 2026');
    expect(menu.querySelector('[data-map-key="' + map + '"] .map-badge-date')?.textContent?.trim()).toBe('Sep 25, 2026');
    expect(Popover.getInstance(oldBadge)).toBeUndefined();
    vi.advanceTimersByTime(86400000);
    expect(refresh).toHaveBeenCalledTimes(2);
    dispose();
    vi.advanceTimersByTime(86400000);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('catches up once after a suspended day and removes its visibility listener on cleanup', () => {
    const visible = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const refresh = vi.fn(), dispose = refreshMapSelectorDate(refresh);
    try {
      // Moving the clock without running timers represents a suspended page.
      vi.setSystemTime(new Date('2026-09-26T12:00:00Z'));
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('visibilitychange'));
      expect(refresh).toHaveBeenCalledOnce();
      dispose();
      vi.setSystemTime(new Date('2026-09-27T12:00:00Z'));
      document.dispatchEvent(new Event('visibilitychange'));
      expect(refresh).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { dispose(); visible.mockRestore(); }
  });

  it('runs the actual main state handler without rebuilding map controls for camera or seed updates', () => {
    createMapLinks();
    const source = readFileSync('src/main.ts', 'utf8');
    const start = source.indexOf('  let lastKnownMap:');
    const end = source.indexOf('\n  const modNavigation', start);
    expect(end).toBeGreaterThan(start);
    // Execute this small registration from main.ts with its host dependencies,
    // avoiding the unrelated application/network boot sequence in that module.
    const script = transpileModule(source.slice(start, end), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
    let map = 'dynamic-main-branch', callback: (state: any) => void = () => {};
    const url = vi.fn(), search = vi.fn(), toolbar = vi.fn(), selector = vi.fn(), clear = vi.fn();
    const runPriority = vi.fn(async () => {}), reportAvailable = vi.fn(), announcements = vi.fn();
    new Function('app', 'debouncedUpdateURL', 'debouncedViewportNotify', 'updateDynamicUIVisibility',
      'updateMapSelectorText', 'clearDynamicMap', 'unifiedSearch', 'pendingDynamicSeed', 'dynamicOpts',
      'runDynamicMap', 'runDynamicMapWithPriority', 'spawnSharing', 'poiContextReady', 'drawingDailyRequest', 'isDynamicMap', 'setSeedReportAvailable', 'allowAnnouncements', script)(
      { getMap: () => map, on: (_name: string, fn: typeof callback) => { callback = fn; }, osd: {} },
      url, search, toolbar, selector, clear, { setDynamicPOIs: vi.fn(), setIndexingState: vi.fn() }, null, {}, vi.fn(), runPriority, undefined, true, undefined, isDynamicMap, reportAvailable, announcements);
    for (let frame = 0; frame < 180; frame++) callback({ map, pos: { x: frame, y: 0, zoom: 0.001 }, seed: frame < 90 ? 1 : 2 });
    expect(url).toHaveBeenCalledTimes(180); expect(search).toHaveBeenCalledTimes(180);
    expect(toolbar).toHaveBeenCalledExactlyOnceWith(map); expect(selector).toHaveBeenCalledExactlyOnceWith(map);
    expect(clear).not.toHaveBeenCalled();
    expect(announcements).not.toHaveBeenCalled();
    map = getAllMapDefinitions().find(([key]) => !isDynamicMap(key))![0];
    callback({ map, pos: { x: 0, y: 0, zoom: 1 } });
    expect(announcements).toHaveBeenCalledExactlyOnceWith(true);
    expect(clear).toHaveBeenCalledOnce(); expect(toolbar).toHaveBeenCalledTimes(2); expect(selector).toHaveBeenLastCalledWith(map);
    map = 'dynamic-main-branch';
    callback({ map }); callback({ map, pos: { x: 1, y: 0, zoom: 1 } });
    expect(runPriority).toHaveBeenCalledOnce(); expect(toolbar).toHaveBeenCalledTimes(3);
    map = 'new-game-plus-dynamic-main-branch';
    callback({ map });
    expect(runPriority).toHaveBeenCalledTimes(2);
    for (let frame = 0; frame < 20; frame++) callback({ map, pos: { x: frame, y: 0, zoom: 1 + frame } });
    expect(runPriority).toHaveBeenCalledTimes(2); expect(toolbar).toHaveBeenCalledTimes(4);
    expect(reportAvailable.mock.calls).toEqual([[true], [false], [true], [true]]);
  });
});

vi.mock('../src/bootstrap', () => ({
  get Popover() { return (globalThis as any).bootstrap?.Popover; },
  get Tooltip() { return (globalThis as any).bootstrap?.Tooltip; },
  get Toast() { return (globalThis as any).bootstrap?.Toast; },
  get Menu() { return (globalThis as any).bootstrap?.Menu; },
  get Drawer() { return (globalThis as any).bootstrap?.Drawer; },
}));
