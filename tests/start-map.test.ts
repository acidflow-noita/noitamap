// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { initStartMapToggle, classicFirst } from '../src/start-map';
import { openingURL, parseURL } from '../src/data_sources/url';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
  history.replaceState(null, '', '/');
});

function setting(reload = vi.fn()) {
  const input = document.createElement('input');
  input.type = 'checkbox';
  document.body.append(input);
  initStartMapToggle(input, undefined, reload);
  return input;
}

it('switches immediately to Classic and restores the requested seed at the same camera on unlock', () => {
  expect(openingURL().map).toBeUndefined();
  history.replaceState(null, '', '/?x=-308&y=4325&z=1176&se=138039348&lng=ru#view');
  const before = parseURL();
  const reload = vi.fn();
  setting(reload).click();
  expect(reload).toHaveBeenCalledOnce();
  expect(setting().checked).toBe(true);
  expect(parseURL()).toMatchObject({map:'regular-main-branch', seed:undefined, pos:before.pos});
  expect(openingURL()).toEqual(parseURL());
  expect(location.search).toContain('lng=ru');
  expect(location.hash).toBe('#view');
  setting().click();
  expect(openingURL()).toMatchObject({map:'dynamic-main-branch', seed:138039348, pos:before.pos});
  expect(sessionStorage.length).toBe(0);
});

it.each(['', 'm=dy&ds=1&se=1&nb=1', 'map=regular-beta', 'm=dn', 'm=dngp&ng=3&se=3332',
  'se=0', 'seed=99', 'ds=1', 'src=mod&m=dy&se=99', 'x=42&y=-50&z=100', 'sr=1'])(
  'locks opening and reloading %s before parsing the requested seed', query => {
    localStorage.setItem('noitamap-classic-first', '1');
    history.replaceState(null, '', '/?' + query);
    const state = openingURL();
    expect(state).toMatchObject({map:'regular-main-branch', seed:undefined, dailySeed:undefined, ngPlus:undefined, seedReportOpen:false});
    expect(parseURL()).toEqual(state);
    expect(openingURL()).toEqual(state);
    setting().click();
    if (query.startsWith('m=dngp')) expect(openingURL()).toMatchObject({ngPlus:3, seed:3332});
  },
);

it.each(['m=dy', 'map=regular-beta', 'm=dn', 'm=dngp&ng=3', 'se=0', 'ds=1', 'src=mod',
  'x=42&y=-50&z=100', 'q=acid', 'poi=abc', 'o=st', 'sr=1', 'u=none'])(
  'respects the requested route for %s when unlocked', query => {
    expect(classicFirst()).toBe(false);
    history.replaceState(null, '', '/?' + query);
    expect(openingURL()).toEqual(parseURL());
  },
);

it('leaves Daily working when storage is unavailable', () => {
  const denied = () => { throw new Error('blocked'); };
  vi.stubGlobal('localStorage', { getItem: denied, setItem: denied });
  const input = setting();
  input.click();
  expect(input.checked).toBe(false);
  expect(input.disabled).toBe(true);
  expect(classicFirst()).toBe(false);
  expect(openingURL().map).toBeUndefined();
});

it.each(['', '?m=dy&se=138039348', '?ds=1'])('avoids early Daily requests when Classic is locked on %s', search => {
  const startup = readFileSync('index.html', 'utf8').split('<script').find(s => s.includes('__noitamapInitialDaily'))!;
  const script = startup.slice(startup.indexOf('>') + 1, startup.indexOf('</script>'));
  const fetch = vi.fn();
  localStorage.setItem('noitamap-classic-first', '1');
  history.replaceState(null, '', '/' + search);
  runInNewContext(script, { window: {}, location, URLSearchParams, localStorage, fetch });
  expect(fetch).not.toHaveBeenCalled();
});
