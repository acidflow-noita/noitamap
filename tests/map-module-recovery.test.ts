// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { loadLiquidModule } from '../src/liquids/load-module';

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
  const submit = (signal: AbortSignal) => {
    dom.dispatchEvent(new Event('pointerdown'));
    return (dom as unknown as Window).__noitamapSeedRecovery!(signal);
  };
  return { dom, fetch, reload, fail, submit };
}

it('retries a missing optional liquid module without reloading the page', async () => {
  vi.useFakeTimers();
  try {
    const { dom, fetch, reload } = start('next');
    vi.stubGlobal('__noitamapLocalRetries', (dom as unknown as Window).__noitamapLocalRetries);
    const payload = new TypeError('error loading dynamically imported module: ' + decoder);
    const load = vi.fn(async () => 'ready').mockImplementationOnce(async () => {
      dom.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload }));
      throw payload;
    });
    const module = loadLiquidModule(load, () => true);
    await vi.runAllTimersAsync();
    expect(await module).toBe('ready');
    expect(load).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
});

it('recovers a submitted seed after a temporary missing generator module', async () => {
  vi.useFakeTimers();
  try {
    const { fetch, reload, fail, submit } = start('previous');
    const report = submit(new AbortController().signal);
    const message = 'Failed to fetch dynamically imported module: ' + decoder;
    fail(message); // Optional preloads after an interaction cannot trigger a reload.
    report(new Error('generation error'));
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockResolvedValueOnce(new Response(entry('previous')))
      .mockResolvedValueOnce(new Response('', { status: 404 }));
    report(new TypeError(message));
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(['/', decoder, decoder]);
    expect(reload).toHaveBeenCalledOnce();
    submit(new AbortController().signal)(new TypeError(message));
    await vi.runAllTimersAsync();
    expect(reload).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it.each(['input', 'wheel', 'abort'])('preserves newer work on %s during a seed retry', async action => {
  vi.useFakeTimers();
  try {
    const { dom, fetch, reload, submit } = start('previous');
    const request = new AbortController();
    const report = submit(request.signal);
    fetch.mockResolvedValueOnce(new Response(entry('previous')))
      .mockResolvedValueOnce(new Response('', { status: 404 }));
    report(new TypeError('error loading dynamically imported module: ' + decoder));
    await vi.advanceTimersByTimeAsync(100);
    if (action === 'abort') request.abort();
    else dom.dispatchEvent(new Event(action));
    await vi.runAllTimersAsync();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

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

it('checks missing dependencies even when the browser only reports their parent', async () => {
  vi.useFakeTimers();
  try {
    const { dom, fetch, reload, fail } = start('previous');
    const first = origin + '/build/overlays-first.js';
    const second = origin + '/build/world-edge-detail-second.js';
    Object.defineProperty(dom, 'performance', { value: { getEntriesByType: () => [
      { name: first, responseStatus: 404 }, { name: second, responseStatus: 404 },
      { name: origin + '/build/loaded.js', responseStatus: 200 },
      { name: origin + '/error.js', responseStatus: 404 },
      { name: 'https://other.example/build/missing.js', responseStatus: 404 },
    ] } });
    const seen = new Set<string>();
    fetch.mockImplementation(async input => {
      const url = String(input);
      if (url === '/') return new Response(entry('previous'));
      if (url !== decoder && !seen.has(url)) {
        seen.add(url);
        return new Response('', { status: 404 });
      }
      return new Response('', { headers: { 'Content-Type': 'text/javascript' } });
    });
    fail('Failed to fetch dynamically imported module: ' + decoder);
    await vi.advanceTimersByTimeAsync(100);
    expect(reload).not.toHaveBeenCalled();
    expect(seen).toEqual(new Set([first, second]));
    await vi.runAllTimersAsync();
    expect(fetch.mock.calls.map(([file]) => String(file))).toEqual(['/', decoder, first, second, first, second]);
    expect(reload).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it('allows a newly exposed lazy import to recover without looping on the same build', async () => {
  vi.useFakeTimers();
  try {
    const { reload, fail } = start('previous');
    const report = async (path: string) => {
      fail('Failed to fetch dynamically imported module: ' + path);
      await vi.runAllTimersAsync();
    };
    await report(decoder);
    await report('/build/png-decode-example.js');
    expect(reload).toHaveBeenCalledOnce();
    await report(origin + '/build/telescope-inputs-test.js');
    expect(reload).toHaveBeenCalledTimes(2);
    await report(origin + '/build/generated-world-test.js');
    expect(reload).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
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

it('leaves the map alone if input precedes a later failed import', async () => {
  const { dom, reload, fail, fetch } = start('previous');
  dom.dispatchEvent(new Event('wheel'));
  fail('Failed to fetch dynamically imported module: ' + decoder);
  await Promise.resolve();
  expect(fetch).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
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
