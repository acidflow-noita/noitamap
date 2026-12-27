// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { takeInitialDailyResponse } from '../src/data_sources/daily_seed';
import { finishNavbarStartup, showStartupFailure, startWhenReady, STARTUP_REQUEST_TIMEOUT_MS } from '../src/startup';

beforeEach(() => { vi.resetModules(); document.body.innerHTML = ''; });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); history.replaceState(null, '', '/'); });

describe('navbar startup', () => {
  function mount() {
    const page = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
    const navbar = page.querySelector('.mapNavbar')!;
    document.body.append(navbar);
    return navbar;
  }

  it('ships the real toolbar and enables it when the handlers are ready', () => {
    const navbar = mount();
    const controls = navbar.querySelector('#map-menu-controls')!;
    const toggler = navbar.querySelector('.navbar-toggler')!;
    expect(navbar.querySelector('.placeholder-wave')).toBeNull();
    expect(toggler.hasAttribute('inert')).toBe(true);
    expect(navbar.hasAttribute('data-navbar-loading')).toBe(true);
    expect(controls.hasAttribute('inert')).toBe(true);
    const button = document.createElement('button');
    button.id = 'dynamicGenerateButton';
    controls.append(button);
    const click = vi.fn(); button.addEventListener('click', click);
    finishNavbarStartup();
    expect(navbar.hasAttribute('data-navbar-loading')).toBe(false);
    expect(controls.hasAttribute('inert')).toBe(false);
    expect(navbar.getAttribute('aria-busy')).toBe('false');
    expect(toggler.hasAttribute('inert')).toBe(false);
    button.click(); expect(click).toHaveBeenCalledOnce();
  });

  it('keeps the controls inert and offers a retry on failure', () => {
    const navbar = mount();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    showStartupFailure(new Error('Map setup failed'), 'Noitamap could not start.', 'Reload page');
    expect(navbar.hasAttribute('data-navbar-loading')).toBe(true);
    expect(navbar.querySelector('#map-menu-controls')!.hasAttribute('inert')).toBe(true);
    expect(navbar.querySelector('.navbar-toggler')!.hasAttribute('inert')).toBe(true);
    expect(navbar.getAttribute('aria-busy')).toBe('false');
    expect(document.querySelector('#startup-error button')!.textContent).toBe('Reload page');
  });
});

describe('document readiness', () => {
  it('starts both expired lookups without waiting on either server', () => {
    const doc = new DOMParser().parseFromString(readFileSync('index.html', 'utf8'), 'text/html');
    const script = [...doc.scripts].find(s => s.textContent.includes('__noitamapInitialDaily'))!.textContent;
    const fetch = vi.fn((_url: string) => new Promise<Response>(() => {}));
    runInNewContext(script, { location: { search: '?m=dy&se=42' }, URLSearchParams, Date, fetch, AbortSignal, window: {},
      localStorage: { getItem: () => null } });
    expect(fetch.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['current_seed.txt', 'previous_seed.txt']);
  });
  it('reuses fresh identities on a pinned custom route and never preloads a forced-live or classic route', async () => {
    const html = readFileSync('index.html', 'utf8');
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const script = [...doc.scripts].find(s => s.textContent.includes('__noitamapInitialDaily'))!.textContent;
    async function requests(search: string, current?: number, previous?: number) {
      const fetch = vi.fn(async (_url: string) => ({ ok: true, clone: () => ({ text: async () => '7' }) }));
      const storage = new Map<string, string>();
      for (const [slot, seed] of [['current', current], ['previous', previous]]) if (seed)
        storage.set('noitamap-' + slot + '-seed-v1', JSON.stringify({ utcDate: new Date().toISOString().slice(0, 10), at: Date.now(), seed }));
      runInNewContext(script, { location: { search }, URLSearchParams, Date, fetch, AbortSignal, window: {},
        localStorage: { getItem: (key: string) => storage.get(key) ?? null } });
      await new Promise(resolve => setTimeout(resolve, 0));
      return fetch.mock.calls.map(([url]) => url.split('/').pop());
    }
    expect(await requests('?m=dy&se=22', 7, 8)).toEqual([]);
    expect(await requests('?m=dy&se=7', 7)).toEqual([]);
    expect(await requests('?m=dy&se=22', 7)).toEqual(['previous_seed.txt']);
    expect(await requests('?m=dy&se=22')).toEqual(['current_seed.txt', 'previous_seed.txt']);
    expect(await requests('?m=dy&se=22&nb=1')).toEqual([]);
    expect(await requests('?m=r&se=22')).toEqual([]);
  });
  it('adopts each parser response once and expires it across a suspended tab or UTC midnight', async () => {
    const now = Date.UTC(2026, 10, 20, 0, 0, 1);
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const read = Promise.resolve(new Response('123'));
    for (const [age, fresh] of [[50, true], [60_000, false], [2000, false]] as const) {
      window.__noitamapInitialDaily = { started: now - age, responses: new Map([['seed', read]]) };
      expect(takeInitialDailyResponse('seed')).toBe(fresh ? read : undefined);
      expect(takeInitialDailyResponse('seed')).toBeUndefined();
      expect(window.__noitamapInitialDaily).toBeUndefined();
    }
  });
  it('starts once after DOM readiness, even if readiness is dispatched again while setup is pending', async () => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    let resolve!: () => void;
    const start = vi.fn(() => new Promise<void>(done => { resolve = done; })), error = vi.fn();
    startWhenReady(start, error); expect(start).not.toHaveBeenCalled();
    document.dispatchEvent(new Event('DOMContentLoaded')); document.dispatchEvent(new Event('DOMContentLoaded'));
    expect(start).toHaveBeenCalledOnce(); resolve(); await Promise.resolve();
    expect(error).not.toHaveBeenCalled();
  });

  it.each(['interactive', 'complete'] as const)('starts when the entrypoint arrives at readyState=%s', state => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue(state);
    const start = vi.fn(async () => {});
    startWhenReady(start, vi.fn()); document.dispatchEvent(new Event('DOMContentLoaded'));
    expect(start).toHaveBeenCalledOnce();
  });

  it.each(['sync', 'async'])('reports a %s initialization failure once', async kind => {
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('complete');
    const failure = new Error('controlled startup failure'), report = vi.fn();
    startWhenReady(() => { if (kind === 'sync') throw failure; return Promise.reject(failure); }, report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledExactlyOnceWith(failure));
    document.dispatchEvent(new Event('DOMContentLoaded')); expect(report).toHaveBeenCalledOnce();
  });

  it('shows one readable recovery message and stops the loading indicators', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    document.body.innerHTML = '<i id="loadingIndicator"></i><div id="map-loading-strip" class="visible fade-out"></div>';
    const failure = new Error('internal details');
    showStartupFailure(failure, 'Map unavailable <test>', 'Reload');
    showStartupFailure(failure, 'Map unavailable <test>', 'Reload');
    expect(document.querySelectorAll('#startup-error')).toHaveLength(1);
    expect(document.getElementById('startup-error')?.textContent).toBe('Map unavailable <test>Reload');
    expect(document.getElementById('startup-error')?.querySelector('test')).toBeNull();
    expect(document.querySelector('#startup-error button')?.textContent).toBe('Reload');
    expect(document.activeElement).toBe(document.querySelector('#startup-error button'));
    expect(document.getElementById('loadingIndicator')?.style.display).toBe('none');
    expect(document.getElementById('map-loading-strip')?.className).toBe('');
    expect(log).toHaveBeenCalledWith('[Noitamap] Startup failed:', failure);
  });

  it('provides recovery text in every existing UI language', () => {
    for (const language of readdirSync('src/locales')) {
      const data = JSON.parse(readFileSync(`src/locales/${language}/translation.json`, 'utf8'));
      expect(data.startup.failed, language).toContain('Noitamap');
      expect(data.startup.retry, language).toMatch(/\S/);
    }
  });
});

describe('translation availability', () => {
  it('provides readable controls while the selected language is still downloading', async () => {
    history.replaceState(null, '', '/?lng=ru');
    let release!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { release = resolve; })));
    const { default: i18n, initializeTranslations } = await import('../src/i18n');
    const loading = initializeTranslations();
    expect(i18n.isInitialized).not.toBe(true);
    expect(i18n.t('dynamicMap.generate.label')).toBe('Generate');
    await vi.waitFor(() => expect(release).toBeDefined());
    const russian = JSON.parse(readFileSync('src/locales/ru/translation.json', 'utf8'));
    release(new Response(JSON.stringify(russian))); await loading;
    expect(i18n.t('dynamicMap.generate.label')).toBe(russian.dynamicMap.generate.label);
  });
  it('starts in English without a locale request', async () => {
    history.replaceState(null, '', '/?lng=en');
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    const { default: i18n, initializeTranslations } = await import('../src/i18n');
    await initializeTranslations();
    expect(i18n.t('dynamicMap.generate.label')).toBe('Generate');
    expect(i18n.t('startup.retry')).toBe('Reload page');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('uses the requested language when its locale responds normally', async () => {
    history.replaceState(null, '', '/?lng=ru');
    const russian = JSON.parse(readFileSync('src/locales/ru/translation.json', 'utf8'));
    const fetcher = vi.fn(async (_url: string) => new Response(JSON.stringify(russian)));
    vi.stubGlobal('fetch', fetcher);
    const { default: i18n, initializeTranslations } = await import('../src/i18n');
    await initializeTranslations();
    expect(i18n.t('dynamicMap.generate.label')).toBe(russian.dynamicMap.generate.label);
    expect(fetcher).toHaveBeenCalledOnce(); expect(fetcher.mock.calls[0][0]).toContain('/ru/translation.json');
  });

  it.each(['headers', 'body'])('falls back to readable English when locale %s stall', async stage => {
    history.replaceState(null, '', '/?lng=ru');
    const controllers: AbortController[] = [];
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
      const controller = new AbortController(); controllers.push(controller); return controller.signal;
    });
    const stalled = (signal: AbortSignal) => new Promise<never>((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    const body = vi.fn();
    const fetcher = vi.fn((_url: string, options: RequestInit) => {
      if (stage === 'headers') return stalled(options.signal!);
      body.mockImplementation(() => stalled(options.signal!));
      return Promise.resolve({ ok: true, status: 200, text: body });
    });
    vi.stubGlobal('fetch', fetcher);
    const { default: i18n, initializeTranslations } = await import('../src/i18n');
    const ready = initializeTranslations();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    if (stage === 'body') await vi.waitFor(() => expect(body).toHaveBeenCalledOnce());
    controllers.forEach(controller => controller.abort(new DOMException('Translation request timed out', 'TimeoutError')));
    await ready;
    expect(timeout).toHaveBeenCalledWith(STARTUP_REQUEST_TIMEOUT_MS);
    expect(i18n.t('dynamicMap.generate.label')).toBe('Generate');
    expect(i18n.t('startup.failed')).toContain('Noitamap');
    expect(i18n.language).toBe('ru'); // Do not overwrite the user's preference.
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([404, 503])('does not leave startup waiting through retries after HTTP %s', async status => {
    history.replaceState(null, '', '/?lng=ru');
    const fetcher = vi.fn(async () => new Response('', { status })); vi.stubGlobal('fetch', fetcher);
    const { default: i18n, initializeTranslations } = await import('../src/i18n');
    await initializeTranslations();
    expect(i18n.t('dynamicMap.generate.label')).toBe('Generate');
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
