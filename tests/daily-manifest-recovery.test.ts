import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { probeBakedDZIs } from '../src/telescope/baked-dzi-loader';
import { BAKED_PLACEMENT_VERSION } from '../src/telescope/baked-placements';
import { TERRAIN_VERSION } from '../src/telescope/terrain-metadata';
import { skyOverviewVersion } from '../src/sky/overview';

const startup = readFileSync('index.html', 'utf8').split('<script').find(s => s.includes('__noitamapInitialDaily'))!;
const script = startup.slice(startup.indexOf('>') + 1, startup.indexOf('</script>'));
const worlds = ['left', 'middle', 'right'] as const;
const seed = 1902800371;
const skyStartedAt = Date.UTC(2026, 11, 13, 0, 3);
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function fixture(late: typeof worlds[number], scenario = 'stalled') {
  vi.useFakeTimers();
  const started = scenario === 'midnight' ? Date.UTC(2026, 11, 13, 23, 59, 58) : Date.UTC(2026, 11, 13, 13);
  vi.setSystemTime(started);
  const owner = new AbortController(), deadline = new AbortController();
  const location = { search: '?m=dy&ds=1', hostname: 'dynamic-map.noitamap.com' };
  const window = { location } as Window;
  const localStorage = { getItem: (k: string) => k === 'noitamap-current-seed-v1'
    ? JSON.stringify({ utcDate: '2026-12-13', seed, at: started }) : null };
  const requests: { world: string; url: string; cache?: string; signal: AbortSignal }[] = [];
  const fetch = vi.fn((url: string, options: RequestInit) => {
    if (!url.endsWith('/manifest.json')) return Promise.resolve({ ok: false });
    const world = new URL(url).hostname.split('.')[0].split('-').at(-1)!;
    const retry = requests.some(item => item.world === world);
    const signal = options.signal!;
    requests.push({ url, world, signal, cache: options.cache });
    const pw = worlds.indexOf(world as typeof late) - 1;
    const manifest = {
      seed: retry && scenario === 'new-seed' || !retry && scenario === 'old-peer' && world === 'left' ? seed + 1 : seed,
      world: retry && scenario === 'wrong-world' ? 'left' : world, gameMode: 'normal', ngPlus: 0,
      baked: true, complete: true, terrainVersion: TERRAIN_VERSION,
      renderId: 'published-' + world, generatedAt: new Date(started + pw).toISOString(),
      skyStartedAt: world === 'middle' ? skyStartedAt : skyStartedAt + pw * 100,
      skyOverviewVersion,
      placementVersion: retry && scenario === 'invalid-placement' ? BAKED_PLACEMENT_VERSION + 1 : BAKED_PLACEMENT_VERSION,
      regions: [{ pw, minX: -17920 + pw * 35840, minY: -31744, fullW: 35840, fullH: 73728, dzi: 'map.dzi' }],
    };
    const quick = scenario === 'slow-pair' ? 1500 : 260;
    const delay = retry ? 240 : world !== late || scenario === 'streaming' ? quick : 9000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ ok: true, json: () =>
        !retry && scenario === 'streaming' && world === late
          ? new Promise(done => setTimeout(() => done(manifest), 5100)) : Promise.resolve(manifest) }), delay);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    });
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', { hidden: scenario === 'hidden' });
  vi.stubGlobal('navigator', { onLine: scenario !== 'offline', connection: { saveData: scenario === 'metered' } });
  vi.stubGlobal('localStorage', localStorage);
  vi.stubGlobal('fetch', fetch);
  runInNewContext(script, { location, window, localStorage, URLSearchParams, Date, fetch, AbortController,
    AbortSignal: { any: scenario === 'legacy' ? undefined : AbortSignal.any, timeout: () => deadline.signal } });
  if (scenario !== 'unclaimed') window.__noitamapInitialDaily!.owner = owner.signal;
  const sky = vi.fn();
  const probe = probeBakedDZIs('daily', Promise.resolve(seed), undefined, sky);
  return { owner, deadline, requests, sky, probe };
}

it.each(worlds)('revalidates just the stalled %s manifest and uses only the middle sky clock', async world => {
  const run = fixture(world);
  await vi.advanceTimersByTimeAsync(2490);
  expect(run.requests).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(400);
  expect(run.requests).toHaveLength(4);
  const [first, second] = run.requests.filter(r => r.world === world);
  expect(first.signal.aborted).toBe(true);
  expect(second.url).toBe(first.url);
  expect(second.cache).toBe('no-cache');
  expect(run.deadline.signal.aborted).toBe(false);
  expect(run.owner.signal.aborted).toBe(false);
  expect(await run.probe).toMatchObject({ baked: true, skyStartedAt, worldRenderIds: {
    left: 'published-left', middle: 'published-middle', right: 'published-right' } });
  expect(run.sky).toHaveBeenCalledOnce();
  expect(run.sky.mock.calls[0][1].skyStartedAt).toBe(skyStartedAt);
});

it.each(['midnight', 'streaming', 'slow-pair', 'switched', 'offline', 'hidden', 'metered', 'old-peer', 'legacy', 'unclaimed', 'connection-change'])(
  'avoids a replacement on %s', async scenario => {
    const run = fixture('middle', scenario);
    await vi.advanceTimersByTimeAsync(1100);
    if (scenario === 'switched') run.owner.abort();
    if (scenario === 'connection-change') vi.stubGlobal('navigator', { connection: { effectiveType: 'slow-2g' } });
    await vi.advanceTimersByTimeAsync(8400);
    expect(run.requests).toHaveLength(3);
    expect((await run.probe).baked).toBe(scenario !== 'old-peer');
  });

it.each(['wrong-world', 'new-seed', 'invalid-placement', 'deadline', 'cancel-reload'])(
  'never accepts an incompatible replacement or extends a canceled probe (%s)', async scenario => {
    const run = fixture('middle', scenario);
    await vi.advanceTimersByTimeAsync(2600);
    if (scenario === 'deadline') run.deadline.abort();
    if (scenario === 'cancel-reload') run.owner.abort();
    await vi.advanceTimersByTimeAsync(1000);
    expect(run.requests).toHaveLength(4);
    expect((await run.probe).baked).toBe(false);
    expect(run.sky).not.toHaveBeenCalled();
    if (scenario === 'deadline' || scenario === 'cancel-reload')
      expect(run.requests.at(-1)!.signal.aborted).toBe(true);
  });
