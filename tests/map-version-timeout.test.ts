import { afterEach, expect, it, vi } from 'vitest';
import { fetchMapVersions, getCachedMapVersions, getTileData, openingTileHint, startMapVersionCheck } from '../src/data_sources/tile_data';
import { STARTUP_REQUEST_TIMEOUT_MS } from '../src/startup';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('keeps the HTML deployment stamp provisional for captures without a version file', async () => {
  vi.resetModules();
  const querySelector = vi.fn(() => ({ content: '1797319900000' }));
  vi.stubGlobal('document', { querySelector });
  const { startMapVersionCheck } = await import('../src/data_sources/tile_data');
  const { cached, unconfirmed, pending } = startMapVersionCheck('nightmare-dynamic-main-branch');
  expect(querySelector).toHaveBeenCalledWith('meta[name="noitamap-build"]');
  expect(Object.values(cached)).toEqual(Array(3).fill('1797319900000'));
  expect(unconfirmed).toEqual(new Set(Object.keys(cached)));
  expect(pending.size).toBe(0);
  vi.resetModules();
});

it('publishes only validated responses while another origin is still pending', async () => {
  const [first, invalid, slow] = getTileData('dynamic-main-branch').map(item => new URL(item.url).origin);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let release!: (response: Response) => void;
  const stalled = new Promise<Response>(resolve => { release = resolve; });
  const fetcher = vi.fn(async (url: URL) => url.origin === slow ? stalled
    : new Response(url.origin === first ? ' actual:version\n' : 'injected&version'));
  vi.stubGlobal('fetch', fetcher);
  const { pending } = startMapVersionCheck('dynamic-main-branch');
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
  expect(await pending.get(first)).toBe('actual:version');
  expect(await pending.get(invalid)).toBeUndefined();
  release(new Response('bad status', { status: 503 }));
  expect(await pending.get(slow)).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it.each(['nightmare-dynamic-main-branch', 'new-game-plus-dynamic-main-branch'] as const)(
  'revalidates the actual %s tiles without requesting known missing version files', async name => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    vi.stubGlobal('localStorage', { getItem: () => 'old-version' });
    const { cached, unconfirmed, pending } = startMapVersionCheck(name);
    expect(pending.size).toBe(0);
    expect(unconfirmed).toEqual(new Set(getTileData(name).map(tile => new URL(tile.url).origin)));
    expect(Object.values(cached)).toHaveLength(3);
    expect(Object.values(cached)).not.toContain('old-version');
    expect(fetcher).not.toHaveBeenCalled();
  });

it('keeps successful per-origin versions and bypasses cached manifests', async () => {
  const fetcher = vi.fn(async (url: URL) => new Response(` ${url.host}-current \n`));
  vi.stubGlobal('fetch', fetcher);
  const versions = await fetchMapVersions('dynamic-main-branch');
  for (const { url } of getTileData('dynamic-main-branch')) {
    const origin = new URL(url).origin;
    expect(versions[origin]).toBe(`${new URL(url).host}-current`);
  }
  expect(fetcher).toHaveBeenCalledTimes(3);
  for (const [, options] of fetcher.mock.calls as any[]) {
    expect(options.cache).toBe('no-store'); expect(options.signal).toBeInstanceOf(AbortSignal);
  }
});

it.each(['headers', 'body'])('keeps stable cached versions if version %s stall', async stage => {
  const cached = getCachedMapVersions('dynamic-main-branch');
  const controllers: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => {
    const controller = new AbortController(); controllers.push(controller); return controller.signal;
  });
  const error = vi.spyOn(console, 'error');
  const warn = vi.spyOn(console, 'warn');
  const stalled = (signal: AbortSignal) => new Promise<never>((_resolve, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const bodies = vi.fn();
  vi.stubGlobal('fetch', vi.fn((_url: URL, options: RequestInit) => {
    if (stage === 'headers') return stalled(options.signal!);
    return Promise.resolve({ status: 200, text: () => { bodies(); return stalled(options.signal!); } });
  }));
  const pending = fetchMapVersions('dynamic-main-branch');
  expect(controllers).toHaveLength(3);
  if (stage === 'body') await vi.waitFor(() => expect(bodies).toHaveBeenCalledTimes(3));
  controllers.forEach(controller => controller.abort(new DOMException('Version request timed out', 'TimeoutError')));
  const versions = await pending;
  expect(Object.keys(versions)).toHaveLength(3);
  expect(versions).toEqual(cached);
  expect(error).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
  expect(timeout).toHaveBeenCalledWith(STARTUP_REQUEST_TIMEOUT_MS);
});

it('limits the untrusted URL hint to its matching DZI and ignores missing or malformed metadata', () => {
  const name = 'dynamic-main-branch';
  const entry = getTileData(name)[0], original = entry.versionHint;
  const path = entry.url.replace(/\.dzi$/, '_files/');
  try {
    entry.versionHint = 'source:revision';
    expect(openingTileHint(name, path)).toBe('source:revision');
    expect(openingTileHint(name, path + 'other/')).toBeUndefined();
    expect(openingTileHint('regular-main-branch', path)).toBeUndefined();
    entry.versionHint = 'wrong&version';
    expect(openingTileHint(name, path)).toBeUndefined();
    delete entry.versionHint;
    expect(openingTileHint(name, path)).toBeUndefined();
  } finally { entry.versionHint = original; }
});

it('keeps late responses from a superseded viewer out of both warm caches', async () => {
  const setItem = vi.fn();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem });
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  vi.stubGlobal('fetch', vi.fn(async () => { await wait; return new Response('older'); }));
  const old = fetchMapVersions('dynamic-main-branch');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('newer')));
  const fresh = await fetchMapVersions('dynamic-main-branch');
  release();
  await old;
  expect(getCachedMapVersions('dynamic-main-branch')).toEqual(fresh);
  expect(setItem).toHaveBeenCalledTimes(3);
  expect(setItem.mock.calls.every(([, value]) => value === 'newer')).toBe(true);
});

it('captures optional publication hints only for dynamic DZI sources and omits unavailable stamps', async () => {
  const { readFileSync } = await import('node:fs');
  const path = await import('node:path');
  const { runInNewContext } = await import('node:vm');
  const script = readFileSync('src/data/data_generators/map_definitions_maker.cjs', 'utf8');
  const definitions = ['dynamic', 'classic'].map(menuGroup => ({
    key: menuGroup, menuGroup, patchDate: '2025-01-25', seed: '17', tileSets: ['middle', 'left', 'right', 'absent', 'temporary'],
  }));
  const save = vi.fn();
  const fs = { readFileSync: () => JSON.stringify(definitions), existsSync: () => false, writeFileSync: save };
  const stamps: string[] = [];
  const fetch = vi.fn(async (input: string | URL) => {
    const url = new URL(input);
    if (url.pathname !== '/currentVersion.txt') return new Response('descriptor');
    stamps.push(url.hostname);
    if (url.hostname.includes('-right.')) throw new Error('offline');
    if (url.hostname.includes('-absent.')) return new Response(null, { status: 404 });
    if (url.hostname.includes('-temporary.')) return new Response(null, { status: 503 });
    return new Response(url.hostname.includes('-left.') ? 'bad version' : ' 12345\n');
  });
  await runInNewContext(script + '\ntileSources', {
    __dirname: '/', require: (id: string) => id === 'node:fs' ? fs : path,
    URL, fetch, AbortSignal,
  });
  const output = JSON.parse(save.mock.calls[0][1]);
  expect(stamps).toHaveLength(5);
  expect(stamps.every(name => name.startsWith('dynamic-'))).toBe(true);
  expect(output.dynamic.map((item: any) => item.versionHint)).toEqual(['12345', undefined, undefined, null, undefined]);
  expect([...output.dynamic, ...output.classic].every(item => item.dziContent === 'descriptor')).toBe(true);
});
