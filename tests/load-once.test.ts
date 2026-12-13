import { expect, it, vi } from 'vitest';
import { loadOnce } from '../src/telescope/load-once';

it('shares the first request and the resolved module without scheduling another import', async () => {
  const module = { paint: vi.fn() };
  const open = vi.fn(async () => module);
  const load = loadOnce(open);
  expect(open).not.toHaveBeenCalled();
  const first = load();
  expect(load()).toBe(first);
  await expect(first).resolves.toBe(module);
  expect(load()).toBe(first);
  expect(open).toHaveBeenCalledOnce();
});

it('shares one failure, then lets the next map retry', async () => {
  const open = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(5);
  const load = loadOnce(open);
  const first = load();
  expect(load()).toBe(first);
  await expect(first).rejects.toThrow('offline');
  await expect(load()).resolves.toBe(5);
  expect(open).toHaveBeenCalledTimes(2);
});
