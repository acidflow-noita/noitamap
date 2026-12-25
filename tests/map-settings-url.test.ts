// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { PARAM_ORDER, openingURL, parseURL, reorderParams, updateURL, updateURLWithSeed } from '../src/data_sources/url';
import { mapSettingKeys, watchMapSettings, writeMapSetting } from '../src/map-settings';
import { clearRetiredMapSettings, shouldUseBakedTerrain } from '../src/renderer_settings';
import { classicFirst } from '../src/start-map';

const settings = 'w=1&sf=1&cr=0&pa=0&cl=1';
const route = 'x=10&y=-20&z=300&m=dngp&se=123&ds=1&ng=2&o=bb,bo&s=1&c=b&poi=item-42&spawn=miner&q=wand&f=w,s&sr=1&u=none&p=1.AA&sun=3';
const retired = ['light-mode', 'spoiler-free', 'skip-creatures', 'portal-animations', 'classic-first'];

afterEach(() => {
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
  localStorage.clear();
  sessionStorage.clear();
});

it('gives each option its own canonical key and preserves the complete deep link', () => {
  expect(new Set(PARAM_ORDER).size).toBe(PARAM_ORDER.length);
  const url = new URL('/?' + settings + '&' + route + '&lng=ru#view', location.href);
  const expected = Object.fromEntries(url.searchParams);
  reorderParams(url);
  expect(Object.fromEntries(url.searchParams)).toEqual(expected);
  expect(url.hash).toBe('#view');
  expect(parseURL(url.href)).toMatchObject({ seed: 123, ngPlus: 2, filters: ['w', 's'], spawnCreatureId: 'miner' });
  history.replaceState(null, '', url);
  updateURL({ map: 'new-game-plus-dynamic-main-branch', pos: { x: 222, y: 5, zoom: .25 } });
  updateURLWithSeed(987, false);
  const params = new URLSearchParams(location.search);
  for (const key of mapSettingKeys) expect(params.getAll(key)).toEqual([expected[key]]);
  expect(params.get('f')).toBe('w,s');
});

async function open(search: string) {
  history.replaceState(null, '', '/' + search);
  vi.resetModules();
  clearRetiredMapSettings();
  openingURL();
  const light = await import('../src/light-mode');
  const spoiler = await import('../src/spoiler-free');
  const creatures = await import('../src/skip-creatures');
  const portals = await import('../src/portal-animations');
  return { ...light, ...spoiler, ...creatures, ...portals };
}

it.each(['', '?w=3&sf=0&cr=1&pa=1&cl=0', '?w=2&sf=bad&cr=bad&pa=bad&cl=bad'])(
  'starts phones with all three worlds and default markers despite old settings for %s', async search => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    for (const key of retired) localStorage.setItem('noitamap-' + key, key === 'portal-animations' ? '0' : '1');
    sessionStorage.setItem('noitamap-before-classic', 'm=dn');
    localStorage.setItem('noitamap-unlocks', 'keep');
    sessionStorage.setItem('keep', 'untouched');
    const api = await open(search);
    expect([api.isLightMode(), api.isSpoilerFree(), api.isSkipCreatures(), api.isPortalAnimations(), classicFirst()])
      .toEqual([false, false, false, true, false]);
    expect(location.search).toBe('');
    expect(Object.keys(localStorage)).toEqual(['noitamap-unlocks']);
    expect(Object.keys(sessionStorage)).toEqual(['keep']);
  });

it('carries only nondefaults into a fresh visit and drops each when switched back', async () => {
  const first = await open('?m=dy&ds=1&se=41#here');
  first.setLightMode(true);
  first.setSpoilerFree(true);
  first.setSkipCreatures(true);
  first.setPortalAnimations(false);
  const link = new URL(location.href);
  expect(Object.fromEntries(link.searchParams)).toMatchObject({ w: '1', sf: '1', cr: '0', pa: '0', se: '41', ds: '1' });
  expect(link.hash).toBe('#here');
  expect(shouldUseBakedTerrain(link.search)).toBe(false);
  for (const key of retired) localStorage.setItem('noitamap-' + key, '0');
  const second = await open(link.search);
  expect(localStorage.length).toBe(0);
  expect([second.isLightMode(), second.isSpoilerFree(), second.isSkipCreatures(), second.isPortalAnimations()])
    .toEqual([true, true, true, false]);
  second.setLightMode(false);
  second.setSpoilerFree(false);
  second.setSkipCreatures(false);
  second.setPortalAnimations(true);
  expect(location.search).toBe('?m=dy&ds=1&se=41');
  expect(shouldUseBakedTerrain(location.search)).toBe(true);
  expect(localStorage.length).toBe(0);
});

it('reopens a history entry only when its effective settings change', () => {
  const reload = vi.fn();
  const dispose = watchMapSettings(reload);
  try {
    writeMapSetting('pa', true);
    history.replaceState(null, '', '/?pa=0&x=10');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(reload).not.toHaveBeenCalled();
    history.replaceState(null, '', '/?sf=1');
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new Event('pageshow'));
    expect(reload).toHaveBeenCalledOnce();
  } finally { dispose(); }
});

it.each(['sf=1', 'cr=0'])('bypasses Daily prepainted tiles before startup for %s', query => {
  const block = readFileSync('index.html', 'utf8').split('<script').find(s => s.includes('__noitamapInitialDaily'))!;
  const script = block.slice(block.indexOf('>') + 1, block.indexOf('</script>'));
  const fetch = vi.fn();
  history.replaceState(null, '', '/?m=dy&ds=1&' + query);
  runInNewContext(script, { window: {}, location, URLSearchParams, fetch });
  expect(fetch).not.toHaveBeenCalled();
  expect(shouldUseBakedTerrain(location.search)).toBe(false);
});
