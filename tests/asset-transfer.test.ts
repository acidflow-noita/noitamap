import { afterEach, expect, it, vi } from 'vitest';
import { readMapAsset } from '../src/asset-transfer';
import { ImmutableTelescopeAssets } from '../src/telescope/immutable-assets';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function stream(signal: AbortSignal, deliveries: number[], finish = true) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      const timers = deliveries.map((at, index) => setTimeout(() => {
        controller.enqueue(Uint8Array.of(index + 1));
        if (index === deliveries.length - 1 && finish) controller.close();
      }, at));
      signal.addEventListener('abort', () => {
        timers.forEach(clearTimeout);
        controller.error(signal.reason);
      });
    },
  }));
}

it('lets an active response run for several stall intervals and disarms its timer on completion', async () => {
  vi.useFakeTimers();
  const get = vi.fn(async (signal: AbortSignal) => stream(signal, [8, 16, 24, 32, 40]));
  const pending = readMapAsset(get, r => r.arrayBuffer(), { idleMs: 10 });
  await vi.advanceTimersByTimeAsync(41);
  expect([...new Uint8Array(await pending)]).toEqual([1, 2, 3, 4, 5]);
  expect(get).toHaveBeenCalledOnce();
  expect(get.mock.calls[0][0].aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it('restarts a stalled response once and never joins bytes from different attempts', async () => {
  vi.useFakeTimers();
  const get = vi.fn(async (_signal: AbortSignal) => new Response('whole file'))
    .mockImplementationOnce(async signal => stream(signal, [8], false));
  const pending = readMapAsset(get, r => r.text(), { idleMs: 10 });
  await vi.advanceTimersByTimeAsync(17);
  expect(get).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toBe('whole file');
  expect(get).toHaveBeenCalledTimes(2);
  expect(get.mock.calls[0][0].reason.name).toBe('TimeoutError');
  expect(get.mock.calls[1][0].aborted).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['TypeError', 'AbortError'])('recovers once from a partial body reported as %s', async name => {
  vi.stubGlobal('caches', undefined);
  const assets = new ImmutableTelescopeAssets();
  const verify = vi.fn(async (_bytes: ArrayBuffer, _status: number) => {});
  const get = vi.fn(async () => new Response('complete')).mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.error(name === 'AbortError'
      ? new DOMException('Interrupted body', name) : new TypeError('Network connection interrupted')); },
  })));
  const read = () => assets.fetchPage('icons', '1', get, verify);
  const [a, b] = await Promise.all([read(), read()]);
  expect(new TextDecoder().decode(a)).toBe('complete');
  expect(a).toBe(b);
  expect(await read()).toBe(a);
  expect(verify).toHaveBeenCalledExactlyOnceWith(a, 200);
  expect(get).toHaveBeenCalledTimes(2);
});

it('ends after one recovery and lets a later request try again', async () => {
  const assets = new ImmutableTelescopeAssets();
  const get = vi.fn(async () => new Response('new'))
    .mockRejectedValueOnce(new TypeError('network')).mockRejectedValueOnce(new TypeError('interrupted'));
  await expect(assets.fetchBlob('atlas', '1', get)).rejects.toThrow('interrupted');
  expect(get).toHaveBeenCalledTimes(2);
  expect(await (await assets.fetchBlob('atlas', '1', get)).text()).toBe('new');
});

it('does not restart canceled, offline, or non-retryable downloads', async () => {
  const controller = new AbortController();
  const get = vi.fn(async (signal: AbortSignal) => stream(signal, [], false));
  const pending = readMapAsset(get, r => r.text(), { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toHaveProperty('name', 'AbortError');
  expect(get).toHaveBeenCalledOnce();
  expect(get.mock.calls[0][0].aborted).toBe(true);
  const offline = vi.fn(async () => { throw new TypeError('offline'); });
  vi.stubGlobal('navigator', { onLine: false });
  await expect(readMapAsset(offline, r => r.blob())).rejects.toThrow('offline');
  expect(offline).toHaveBeenCalledOnce();
  const missing = vi.fn(async () => new Response('missing', { status: 404 }));
  expect(await readMapAsset(missing, async r => r.status)).toBe(404);
  expect(missing).toHaveBeenCalledOnce();
});
