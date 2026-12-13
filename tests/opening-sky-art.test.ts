import { afterEach, expect, it, vi } from 'vitest';
import { skyArt, skyCaptures, startSkyFiles } from '../src/sky/opening-art';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function fixture(read: typeof fetch) {
  vi.stubGlobal('document', {});
  vi.stubGlobal('location', { protocol: 'https:' });
  const fetcher = vi.fn(read);
  vi.stubGlobal('fetch', fetcher);
  const send = vi.fn();
  const worker = { postMessage: send } as unknown as Worker;
  return { worker, send, fetcher };
}

it.each(['regular', 'nightmare', 'ng-plus'] as const)('queues just the %s sky before the worker starts', async mode => {
  const { worker, send, fetcher } = fixture(async url => new Response(url === skyArt ? 'stars' : 'sky'));
  const cancel = startSkyFiles(worker, mode, true);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([skyArt, skyCaptures[mode]]);
  expect(fetcher.mock.calls.every(([, init]) => init?.priority === 'high')).toBe(true);
  expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'prime', mode, receiving: true, detail: true });
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  const [{ type, art, capture }, transfers] = send.mock.calls[1];
  expect(type).toBe('files');
  expect(new TextDecoder().decode(art)).toBe('stars');
  expect(new TextDecoder().decode(capture)).toBe('sky');
  expect(transfers).toEqual([art, capture]);
  cancel?.();
});

it('keeps a successful sky download when the other input needs a worker retry', async () => {
  const { worker, send } = fixture(async url => url === skyArt ? new Response('real')
    : new Response('<html>', { headers: { 'content-type': 'text/html' } }));
  startSkyFiles(worker, 'regular', false);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  const [files, transfers] = send.mock.calls[1];
  expect(files.capture).toBeUndefined();
  expect(transfers).toEqual([files.art]);
});

it.each([true, false])('aborts both obsolete or timed-out files, disposed=%s', async disposed => {
  vi.useFakeTimers();
  const { worker, send, fetcher } = fixture((_, init) => new Promise<Response>((_, reject) => {
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
  }));
  const cancel = startSkyFiles(worker, 'ng-plus', false)!;
  if (disposed) cancel();
  await vi.runAllTimersAsync();
  expect(fetcher.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
  if (disposed) expect(send).toHaveBeenCalledOnce();
  else expect(send).toHaveBeenLastCalledWith({ type: 'files', art: undefined, capture: undefined }, []);
});
