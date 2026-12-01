// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

const script = readFileSync('index.html', 'utf8').match(/<script id="map-module-recovery"[^>]*>([\s\S]*?)<\/script>/)![1];
const install = new Function('window', 'document', 'location', 'navigator', 'sessionStorage', 'fetch', 'DOMParser', script);
const origin = 'https://dynamic-map.noitamap.com';
const entry = (version: string) => `<script type="module" src="/build/map-entry-${version}.js"></script>`;
const decoder = origin + '/build/png-decode-example.js';

function start(version: string, mime = 'application/javascript') {
  const dom = new DOMParser().parseFromString(entry('previous'), 'text/html');
  const reload = vi.fn();
  const fetch = vi.fn(async (url: string | URL) => String(url) === '/'
    ? new Response(entry(version))
    : new Response('', { headers: { 'Content-Type': mime } }));
  const stored = new Map();
  install(dom, dom, { origin, href: origin + '/?x=4869&y=10723', reload }, { onLine: true },
    { getItem: stored.get.bind(stored), setItem: stored.set.bind(stored) }, fetch, DOMParser);
  const fail = (message: string) => dom.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload: new TypeError(message) }));
  return { dom, fetch, reload, fail };
}

it('recovers a missing startup module across releases with the map URL intact', async () => {
  const { dom, fetch, reload } = start('next');
  dom.querySelector('script')!.dispatchEvent(new Event('error'));
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(['/']);
});

it('replaces a stale browser response once when the same release serves JavaScript again', async () => {
  const { fetch, reload, fail } = start('previous');
  fail('error loading dynamically imported module: ' + decoder);
  await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
  expect(fetch).toHaveBeenCalledWith(new URL(decoder), { cache: 'reload' });
  fail('error loading dynamically imported module: ' + decoder);
  await vi.waitFor(() => expect(fetch.mock.calls).toHaveLength(3));
  expect(reload).toHaveBeenCalledOnce();
});

it('keeps application exceptions and persistent missing modules from causing reload loops', async () => {
  const { fetch, reload, fail } = start('previous', 'text/html');
  fail('unknown material');
  expect(fetch).not.toHaveBeenCalled();
  fail('Failed to fetch dynamically imported module: ' + decoder);
  await vi.waitFor(() => expect(fetch.mock.calls).toHaveLength(2));
  expect(reload).not.toHaveBeenCalled();
});
