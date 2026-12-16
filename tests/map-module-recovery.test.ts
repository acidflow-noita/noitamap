// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';

const script = readFileSync('index.html', 'utf8').match(/<script id="map-module-recovery"[^>]*>([\s\S]*?)<\/script>/)![1];
const install = new Function('window', 'document', 'location', 'navigator', 'sessionStorage', 'fetch', 'DOMParser', script);
const origin = 'https://dynamic-map.noitamap.com';
const entry = (version: string) => `<script type="module" src="/build/map-entry-${version}.js"></script>`;
const decoder = origin + '/build/png-decode-example.js';

function start(version: string, mime = 'application/javascript') {
  const dom = new DOMParser().parseFromString(`<base href="${origin}/">` + entry('previous'), 'text/html');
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

it('waits for a rolling deployment to serve its own immutable file, then reloads just once', async () => {
  vi.useFakeTimers();
  try {
    const { fetch, reload, fail } = start('previous');
    fetch.mockResolvedValueOnce(new Response(entry('previous')))
      .mockResolvedValueOnce(new Response('', { status: 404 }))
      .mockResolvedValueOnce(new Response('', { status: 404 }));
    fail('Failed to fetch dynamically imported module: ' + decoder);
    await vi.advanceTimersByTimeAsync(410);
    expect(reload).not.toHaveBeenCalled();
    fail('Failed to fetch dynamically imported module: ' + decoder);
    await vi.runAllTimersAsync();
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(['/', decoder, decoder, decoder]);
    expect(reload).toHaveBeenCalledOnce();
    fail('Failed to fetch dynamically imported module: ' + decoder);
    await vi.runAllTimersAsync();
    expect(reload).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it.each(['pointerdown', 'keydown', 'wheel', 'input', 'pagehide', 'popstate'])(
  'cancels a delayed refresh after %s', async event => {
    vi.useFakeTimers();
    try {
      const { dom, fetch, reload, fail } = start('previous');
      fetch.mockResolvedValueOnce(new Response(entry('previous')))
        .mockResolvedValueOnce(new Response('', { status: 404 }));
      fail('Failed to fetch dynamically imported module: ' + decoder);
      await vi.advanceTimersByTimeAsync(100);
      dom.dispatchEvent(new Event(event));
      await vi.runAllTimersAsync();
      expect(reload).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  },
);

it('bounds missing-file probes and ignores other origins', async () => {
  vi.useFakeTimers();
  try {
    const { fetch, reload, fail } = start('previous');
    fetch.mockImplementation(async url => String(url) === '/'
      ? new Response(entry('previous')) : new Response('', { status: 404 }));
    fail('Failed to fetch dynamically imported module: https://other.example/build/no.js');
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(1);
    fail('Failed to fetch dynamically imported module: ' + decoder);
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(7);
    expect(reload).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('does not refresh over an edit made while checking the active release', async () => {
  const { dom, fetch, reload, fail } = start('next');
  fetch.mockImplementationOnce(async () => {
    dom.dispatchEvent(new Event('input'));
    return new Response(entry('next'));
  });
  fail('Failed to fetch dynamically imported module: ' + decoder);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(fetch).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
});

it.each([false, true])('verifies the missing import even if the entry failure arrived first (%s)', async entryFirst => {
  vi.useFakeTimers();
  try {
    const { dom, fetch, reload, fail } = start('previous');
    let attempts = 0;
    fetch.mockImplementation(async url => {
      if (String(url) === '/') return new Response(entry('previous'));
      if (String(url) === decoder && ++attempts === 1) return new Response('', { status: 404 });
      return new Response('', { headers: { 'content-type': 'application/javascript' } });
    });
    const entryError = () => dom.querySelector('script')!.dispatchEvent(new Event('error'));
    if (entryFirst) entryError();
    fail('Failed to fetch dynamically imported module: ' + decoder);
    if (!entryFirst) entryError();
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(attempts).toBe(2);
    expect(reload).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});
