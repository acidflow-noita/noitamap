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
  history.replaceState(null, '', '/');
});

function setting() {
  const input = document.createElement('input');
  input.type = 'checkbox';
  document.body.append(input);
  initStartMapToggle(input);
  return input;
}

it('remembers the landing map and leaves the current URL alone', () => {
  expect(openingURL().map).toBeUndefined();
  setting().click();
  expect(setting().checked).toBe(true);
  expect(location.search).toBe('');
  expect(parseURL().map).toBeUndefined();
  expect(openingURL().map).toBe('regular-main-branch');
  history.replaceState(null, '', '/?lng=ru&utm_source=wiki');
  expect(openingURL().map).toBe('regular-main-branch');
  setting().click();
  expect(openingURL().map).toBeUndefined();
});

it.each(['m=dy', 'map=regular-beta', 'm=dn', 'm=dngp&ng=3', 'se=0', 'ds=1', 'src=mod',
  'x=42&y=-50&z=100', 'q=acid', 'poi=abc', 'o=st', 'sr=1', 'u=none'])(
  'respects the requested route for %s', query => {
    setting().click();
    expect(classicFirst()).toBe(true);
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

it('avoids the early Daily requests on a classic landing', () => {
  const startup = readFileSync('index.html', 'utf8').split('<script').find(s => s.includes('__noitamapInitialDaily'))!;
  const script = startup.slice(startup.indexOf('>') + 1, startup.indexOf('</script>'));
  const fetch = vi.fn();
  setting().click();
  runInNewContext(script, { window: {}, location, URLSearchParams, localStorage, fetch });
  expect(fetch).not.toHaveBeenCalled();
});
