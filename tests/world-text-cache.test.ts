import { afterEach, expect, it, vi } from 'vitest';
import { identifySearchText, sameSearchText, validSearchText } from '../src/search/world-text-cache';
import { primeSearchText, WorldSearch } from '../src/search/world-search';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const rows = [{ id: 'a,b' }, { id: 'c' }, { id: 'ä' }];
const key = async (pois = rows, locale = 'en', map = 'dy') => (await identifySearchText(map, locale, pois))!;

it('binds a saved dictionary to the ordered IDs, language and map', async () => {
  const first = await key();
  expect(first.order).toHaveLength(32);
  expect(sameSearchText(first, await key([...rows]))).toBe(true);
  expect(sameSearchText(first, (await identifySearchText('dy', 'en', rows, undefined, '/new-labels.js'))!)).toBe(false);
  for (const other of [await key([...rows].reverse()), await key([{ id: 'a' }, { id: 'b,c' }, rows[2]]),
    await key(rows.slice(1)), await key(rows, 'fr'), await key(rows, 'en', 'dn')])
    expect(sameSearchText(first, other)).toBe(false);
  vi.stubGlobal('crypto', { subtle: { digest: () => Promise.reject(new Error('blocked')) } });
  expect(await key()).toBeUndefined();
  vi.stubGlobal('crypto', undefined);
  expect(await key()).toBeUndefined();
});

it('rejects invalid dictionaries, damaged digests and out-of-bounds group references', async () => {
  const saved = { ...await key(), table: { texts: ['wand', 'spell'], groups: Int32Array.of(0, -1, 1) } };
  expect(validSearchText(saved)).toBe(true);
  for (const bad of [undefined, {}, { ...saved, order: new Uint8Array(30) }, { ...saved, revision: null },
    ...[{ texts: ['wand', 5] }, { texts: new Array(2) }, { texts: [] }, { groups: [0, 1] },
      { groups: Int32Array.of(-2, 0) }, { groups: Int32Array.of(2, 0) },
      { groups: Int32Array.of(0) }].map(patch => ({ ...saved, table: { ...saved.table, ...patch } }))])
    expect(validSearchText(bad as any)).toBe(false);
});

function workers() {
  const created: FakeWorker[] = [];
  class FakeWorker {
    onmessage?: (message: any) => void;
    onerror?: () => void;
    terminate = vi.fn();
    postMessage = vi.fn();
    constructor() { created.push(this); }
    receive(data: any) { this.onmessage?.({ data }); }
  }
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('indexedDB', {});
  return created;
}

it.each(['early', 'late'])('adopts an %s worker only for the matching world and receipt', async when => {
  const all = workers(), parent = new AbortController();
  const close = primeSearchText('a', parent.signal)!;
  const worker = all[0], receipt = await key();
  expect(worker.postMessage).toHaveBeenCalledWith({ type: 'prepare', world: 'a' });
  const send = () => worker.receive({ type: 'prepared', saved: { ...receipt, count: 3, buildMs: 1 } });
  if (when === 'early') send();
  const other = new WorldSearch(vi.fn(), vi.fn(), 'b');
  expect(other.preparing).toBeUndefined();
  const active = new WorldSearch(vi.fn(), vi.fn(), 'a');
  close();
  parent.abort();
  expect(worker.terminate).not.toHaveBeenCalled();
  if (when === 'late') send();
  const saved = await active.preparing;
  expect(active.restore(saved, receipt, 2)).toBe(false);
  expect(active.restore(saved, await key(rows, 'uk'), 3)).toBe(false);
  expect(active.restore(saved, undefined, 3)).toBe(false);
  expect(active.restore(saved, receipt, 3)).toBe(true);
  expect(all.length).toBe(2);
  active.search(['wand']);
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'query', query: '["wand"]', terms: ['wand'] });
  active.dispose();
  other.dispose();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('terminates unclaimed reads on replacement, abort, error and expiry', () => {
  vi.useFakeTimers();
  const all = workers(), parent = new AbortController();
  const stale = primeSearchText('a', parent.signal)!;
  primeSearchText('b', parent.signal);
  stale();
  expect(all[1].terminate).not.toHaveBeenCalled();
  parent.abort();
  primeSearchText('aborted', parent.signal);
  primeSearchText('c', new AbortController().signal);
  all[2].onerror!();
  primeSearchText('d', new AbortController().signal);
  vi.runAllTimers();
  expect(all).toHaveLength(4);
  for (const worker of all) expect(worker.terminate).toHaveBeenCalledOnce();
});

it('never saves a late fingerprint after replacing a live index', async () => {
  const all = workers(), receipt = await key();
  for (const cancelled of [false, true]) {
    const search = new WorldSearch(vi.fn(), vi.fn(), 'seed');
    search.add({ id: 'one', searchText: 'wand' });
    const worker = all.at(-1)!;
    search.finish(vi.fn(), Promise.resolve(receipt));
    if (cancelled) search.dispose();
    await Promise.resolve();
    expect(worker.postMessage.mock.calls.map(([data]) => data.type))
      .toEqual(cancelled ? ['build'] : ['build', 'save']);
    if (!cancelled) search.dispose();
  }
});

it('shares the running search thread without crossing owner boundaries during a map change', async () => {
  const all = workers(), refresh = vi.fn(), old = new WorldSearch(vi.fn(), vi.fn(), 'old');
  const worker = all[0], query = '["wand"]';
  old.search(['wand']);
  const parent = new AbortController();
  primeSearchText('next', parent.signal);
  expect(all).toHaveLength(1);
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'prepare', world: 'next', slot: 1 });
  worker.receive({ type: 'result', query, slots: Uint32Array.of(8) });
  expect(old.search(['wand'])).toEqual(Uint32Array.of(8));
  const receipt = await key();
  worker.receive({ type: 'prepared', slot: 1, saved: { ...receipt, count: 3, buildMs: 1 } });
  old.dispose();
  expect(worker.terminate).not.toHaveBeenCalled();
  const next = new WorldSearch(refresh, vi.fn(), 'next');
  expect(next.restore(await next.preparing, receipt, 3)).toBe(true);
  parent.abort();
  expect(next.search(['wand'])).toBeUndefined();
  worker.receive({ type: 'result', slot: 0, query, slots: Uint32Array.of(8) });
  expect(refresh).not.toHaveBeenCalled();
  worker.receive({ type: 'result', slot: 1, query, slots: Uint32Array.of(1) });
  expect(next.search(['wand'])).toEqual(Uint32Array.of(1));
  expect(refresh).toHaveBeenCalledOnce();
  next.dispose();
  expect(worker.terminate).toHaveBeenCalledOnce();
});

it('cancels a speculative read independently and reports a thread failure to the current owner once', () => {
  const all = workers(), failed = vi.fn();
  const old = new WorldSearch(vi.fn(), failed, 'existing');
  const stale = primeSearchText('candidate', new AbortController().signal)!;
  stale();
  const thread = all[0];
  expect(thread.postMessage).toHaveBeenLastCalledWith({ type: 'close', slot: 1 });
  expect(thread.terminate).not.toHaveBeenCalled();
  primeSearchText('replacement', new AbortController().signal);
  expect(thread.postMessage).toHaveBeenLastCalledWith({ type: 'prepare', world: 'replacement', slot: 2 });
  thread.onerror!();
  expect(failed).toHaveBeenCalledOnce();
  old.dispose();
  expect(thread.terminate).toHaveBeenCalledOnce();
  const next = new WorldSearch(vi.fn(), vi.fn(), 'replacement');
  expect(all).toHaveLength(2);
  expect(next.preparing).toBeUndefined();
  next.dispose();
});

it('preserves the original order fingerprint across batch boundaries and escaped IDs', async () => {
  const ids = Array.from({ length: 40987 }, (_, i) => ({ id: 'd-pw_-1_0_enemies_' + i }));
  const check = async (pois: typeof ids) => {
    const bytes = new TextEncoder().encode(JSON.stringify(pois.map(p => p.id)));
    const original = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    expect((await key(pois)).order).toEqual(original);
  };
  for (const size of [0, 511, 512, 513, 1024, 1025, ids.length]) await check(ids.slice(0, size));
  ids[511].id = ',"\\\n\0';
  ids[512].id = '世界';
  ids[1023].id = '\ud800';
  ids.at(-1)!.id = '☂️';
  await check(ids);
  await check([...ids].reverse());
  const Encoder = TextEncoder;
  vi.stubGlobal('TextEncoder', class { encode(s: string) { return new Encoder().encode(s); } });
  await check(ids);
});

it('captures the requested IDs before a fresh dictionary finishes building', async () => {
  const pois = Array.from({ length: 600 }, (_, i) => ({ id: String(i) }));
  const previous = await key(pois);
  let start!: () => void;
  const afterBuild = new Promise<void>(resolve => { start = resolve; });
  const deferred = identifySearchText('dy', 'en', pois, afterBuild);
  pois[200].id = 'later';
  start();
  expect(await deferred).toEqual(previous);
  expect(await key(pois)).not.toEqual(previous);
});

it('keeps localized search labels, English fallbacks and nested values across a language switch', async () => {
  const [{ gameTranslator }, { default: i18next }] = await Promise.all([
    import('../src/game-translations/translator'), import('../src/i18n'),
  ]);
  const en = { gameContent: { items: { bottle: 'Flask', egg: 'Egg' } } };
  const de = { gameContent: { items: { bottle: 'Flasche', nested: '$t(gameContent.items.bottle)' },
    materials: { water: 'Wasser' }, ui: { KEY: 'Taste' } } };
  await i18next.init({ lng: 'de', fallbackLng: 'en', defaultNS: 'translation',
    resources: { en: { translation: en }, de: { translation: de } } });
  const labels = gameTranslator.forSearch();
  expect(labels).not.toBe(gameTranslator);
  expect(labels.translateItem('bottle')).toBe('Flasche');
  expect(labels.translateItem('egg')).toBe('Egg');
  expect(labels.translateItem('KEY')).toBe('Taste');
  expect(labels.translateMaterial('mat_water')).toBe('Wasser');
  expect(labels.translateItem('nested')).toBe('Flasche');
  expect(labels.translateItem('unknown')).toBe('unknown');
  await i18next.changeLanguage('en');
  expect(labels.translateItem('bottle')).toBe('Flask');
});
