import { afterEach, expect, it, vi } from 'vitest';
import { fetchMapVersions, getCachedMapVersions, getTileData, startMapVersionCheck } from '../src/data_sources/tile_data';
import { STARTUP_REQUEST_TIMEOUT_MS } from '../src/startup';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('publishes only validated responses while another origin is still pending', async () => {
  const [first, invalid, slow] = getTileData('dynamic-main-branch').map(item => new URL(item.url).origin);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let release!: (response: Response) => void;
  const stalled = new Promise<Response>(resolve => { release = resolve; });
  const fetcher = vi.fn(async (url: URL) => url.origin === slow ? stalled
    : new Response(url.origin === first ? ' actual:version\n' : 'injected&version'));
  vi.stubGlobal('fetch', fetcher);
  const { published, cached, ready } = startMapVersionCheck('dynamic-main-branch');
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
  expect(published).toEqual(new Map([[first, 'actual:version']]));
  release(new Response('bad status', { status: 503 }));
  expect(await ready).toEqual({ [first]: 'actual:version', [invalid]: cached[invalid], [slow]: cached[slow] });
  expect(published).toEqual(new Map([[first, 'actual:version']]));
  expect(fetcher).toHaveBeenCalledTimes(3);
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
