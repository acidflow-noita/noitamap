import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({
  open: vi.fn(), read: vi.fn(), complete: vi.fn(), failure: vi.fn(), get: vi.fn(), put: vi.fn(), abort: vi.fn(),
}));
vi.mock('../src/telescope/cache-storage', () => ({
  OptionalCacheDatabase: class { open = storage.open; read = storage.read; complete = storage.complete; },
  warnCacheFailure: storage.failure,
}));
import { preparedWorldPart, primeWorldPart, readWorldPart, saveWorldParts } from '../src/telescope/prepared-world-cache';

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('IDBKeyRange', { upperBound: vi.fn() });
  const tx = {
    abort: storage.abort, objectStore: (name: string) => name === 'parts'
      ? { put: storage.put, get: storage.get }
      : { put: vi.fn(), index: () => ({ openKeyCursor: () => ({}) }) },
  };
  storage.open.mockResolvedValue({ transaction: () => tx });
  storage.read.mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

it.each(['upload', 'clip'])('clones a %s before detaching the live buffer and observes a late write failure', async kind => {
  let fail!: (err: Error) => void;
  storage.complete.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
  let disk: Uint32Array | undefined;
  storage.put.mockImplementation(value => { disk = structuredClone(value); });
  const live = new Uint32Array([5, 13, 27, 32]);
  if (kind === 'upload') {
    await saveWorldParts('seed', 'terrain/', new Map([['4096', live]]), 'clone');
    expect(storage.put).toHaveBeenCalledWith(live, ['seed', 'terrain/4096']);
  } else {
    expect(await preparedWorldPart('seed', 'clip/v2', async () => live, 'clone')).toBe(live);
  }
  structuredClone(live, { transfer: [live.buffer] });
  expect(live.byteLength).toBe(0);
  expect(disk).toEqual(new Uint32Array([5, 13, 27, 32]));
  expect(storage.failure).not.toHaveBeenCalled();
  const error = new Error('commit failed');
  fail(error);
  await vi.waitFor(() => expect(storage.failure).toHaveBeenCalledWith('[World cache] Write failed', error));
});

it('waits for a commit in a disposable worker', async () => {
  let confirm!: () => void;
  storage.complete.mockReturnValue(new Promise<void>(resolve => { confirm = resolve; }));
  const published = vi.fn();
  const pending = preparedWorldPart('seed', 'markers/v1', async () => 42).then(published);
  await vi.waitFor(() => expect(storage.put).toHaveBeenCalled());
  expect(published).not.toHaveBeenCalled();
  confirm();
  await pending;
  expect(published).toHaveBeenCalledWith(42);
});

it('returns the live data and aborts the inventory update on a synchronous clone error', async () => {
  storage.complete.mockResolvedValue(undefined);
  storage.put.mockImplementation(() => { throw new Error('quota'); });
  expect(await preparedWorldPart('seed', 'part', async () => 42, 'clone')).toBe(42);
  expect(storage.abort).toHaveBeenCalled();
  expect(storage.failure).toHaveBeenCalledOnce();
});

it('adopts the exact in-flight part once and avoids exposing transferred data on later reads', async () => {
  const lifetime = new AbortController();
  let resolve!: (value: Uint8Array) => void;
  const bytes = new Uint8Array([77]);
  storage.read.mockReturnValueOnce(new Promise<Uint8Array>(done => { resolve = done; }));
  primeWorldPart('A', 'markers/1', lifetime.signal);
  await vi.waitFor(() => expect(storage.get).toHaveBeenCalledWith(['A', 'markers/1']));
  const adopted = readWorldPart('A', 'markers/1');
  lifetime.abort();
  resolve(bytes);
  expect(await adopted).toBe(bytes);
  expect(storage.read).toHaveBeenCalledTimes(1);
  structuredClone(bytes, { transfer: [bytes.buffer] });
  storage.read.mockResolvedValueOnce(new Uint8Array([77]));
  expect(await readWorldPart('A', 'markers/1')).toEqual(new Uint8Array([77]));
  expect(storage.read).toHaveBeenCalledTimes(2);
});

it('keeps world identities and filters separate on abort, replacement or one-shot adoption', async () => {
  const old = new AbortController(), current = new AbortController();
  storage.read.mockResolvedValueOnce('old').mockResolvedValueOnce('new');
  const releaseOld = primeWorldPart('A/0','markers',old.signal);
  primeWorldPart('A/0','markers',current.signal);
  old.abort();
  releaseOld?.();
  expect(await readWorldPart('A', '0/markers')).toBe('new');
  expect(await readWorldPart('A/0', 'markers-v2')).toBeUndefined();
  expect(await readWorldPart('A/0', 'markers')).toBe('old');
  expect(storage.get).toHaveBeenCalledTimes(3);
  primeWorldPart('B', 'clip', current.signal);
  current.abort();
  expect(primeWorldPart('C', 'clip', current.signal)).toBeUndefined();
  await readWorldPart('B','clip');
  expect(storage.get).toHaveBeenCalledTimes(5);
});

it('drops an opening hint if another camera or renderer takes over', async () => {
  vi.useFakeTimers();
  try {
    storage.read.mockResolvedValueOnce('old').mockResolvedValueOnce('new');
    primeWorldPart('A', 'clip', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(5100);
    expect(await readWorldPart('A','clip')).toBe('new');
  } finally { vi.useRealTimers(); }
});
