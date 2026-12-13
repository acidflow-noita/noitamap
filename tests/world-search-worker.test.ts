import { afterEach, expect, it, vi } from 'vitest';

const { read, save } = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock('../src/telescope/prepared-world-cache', () => ({ readWorldPart: read, saveWorldParts: save }));
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); vi.clearAllMocks(); });

const table = (name: string) => ({ groups: Int32Array.of(0), texts: [name] });
const saved = { table: table('old'), revision: 'en', order: new Uint8Array(32) };

it('keeps the outgoing index usable and rejects a late disk read after a new build or cancellation', async () => {
  const port = { postMessage: vi.fn(), onmessage: null as any };
  vi.stubGlobal('self', port);
  await import('../src/search/world-search-worker');
  const send = (data: object) => port.onmessage({ data });
  let finish!: (value: typeof saved) => void;
  read.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  await send({ type: 'build', table: table('wand') });
  const opening = send({ type: 'prepare', world: 'next', slot: 1 });
  await send({ type: 'query', terms: ['wand'], query: 'wand' });
  expect(port.postMessage.mock.calls.at(-1)?.[0]).toMatchObject({ slot: 0, slots: Uint32Array.of(0) });
  await send({ type: 'build', table: table('water'), slot: 1, keep: true });
  port.postMessage.mockClear();
  finish(saved);
  await opening;
  expect(port.postMessage).not.toHaveBeenCalled();
  await send({ type: 'query', terms: ['water'], query: 'water', slot: 1 });
  await send({ type: 'query', terms: ['water'], query: 'water' });
  expect(port.postMessage.mock.calls.map(([m]) => [m.slot, [...m.slots]])).toEqual([[1, [0]], [0, []]]);
  await send({ type: 'save', world: 'old', receipt: saved });
  expect(save).not.toHaveBeenCalled();
  await send({ type: 'save', world: 'next', receipt: saved, slot: 1 });
  expect(save).toHaveBeenCalledOnce();
  expect(save.mock.calls[0][0]).toBe('next');
  const cancelled = send({ type: 'prepare', world: 'aborted', slot: 2 });
  await send({ type: 'close', slot: 2 });
  port.postMessage.mockClear();
  finish(saved);
  await cancelled;
  expect(port.postMessage).not.toHaveBeenCalled();
});
