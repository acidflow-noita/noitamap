import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PAGE_ITEMS, sharePOIPages, unpackGenerationPage } from '../src/telescope/generation-page';
import { assignPoiIds } from '../src/telescope/poi-ids';
import type { GenerationResult, POI } from '../src/telescope/telescope-adapter';

const workers = vi.hoisted(() => ({ take: vi.fn(), release: vi.fn() }));
vi.mock('../src/telescope/marker-worker-client', () => ({
  takeMarkerWorker: workers.take,
  releaseMarkerWorker: workers.release,
  mayRetainMarkerWorker: () => true,
}));

const sprite = { x: 0, y: 0, w: 14, h: 22 };
const atlas = Object.fromEntries(['enemy:sheep', 'enemy:ghost_crystal', 'enemy:ghost', 'enemy:miner_weak',
  'item:heart_mimic', 'item:heart_extrahp', 'enemy:teleport_event'].map(key => [key, sprite]));
let api: typeof import('../src/telescope/poi-spatial-index');
let messages: any[];
let terminate: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() });
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json(atlas)));
  api = await import('../src/telescope/poi-spatial-index');
  await api.buildMarkerIndex({ poisByPW: {} } as GenerationResult);
  expect(api.getAtlas()).toEqual(atlas);
  vi.stubGlobal('Worker', class {});
  messages = [];
  terminate = vi.fn();
  // Exchange cloned messages with the real projection worker, one task at a time.
  let queue = Promise.resolve();
  const worker = {
    onmessage: (_event: { data: unknown }) => {},
    terminate,
    postMessage(value: unknown, transfer?: Transferable[]) {
      const data = structuredClone(value, { transfer });
      messages.push(data);
      queue = queue.then(() => self.onmessage!({ data } as MessageEvent) as any);
    },
  };
  vi.stubGlobal('self', { postMessage(data: unknown) { worker.onmessage({ data: structuredClone(data) }); } });
  await import('../src/telescope/marker-index-worker');
  workers.take.mockReturnValue({ worker });
});
afterEach(() => vi.unstubAllGlobals());

function world() {
  const pois = (length: number) => Array.from({ length }, (_, i): POI => {
    const x = i === 2 ? -0 : i - .25, y = i - 52.75;
    if (i % 17 === 0) return { type: 'item', x, y, item: 'heart' };
    const names = ['sheep', 'data/entities/animals/ghost_crystal.xml', 'miner_weak', 'dark_alchemist',
      'teleport_event', 'ghost', 'missing'];
    const items = Array.from({ length: i % 11 ? 1 : 3 }, (_, j) => ({
      type: 'entity', entity: names[(i+j) % names.length], x, y: y + j,
    }));
    return { type: 'enemies', items, x, y, biome: 'coalmine' };
  });
  return { seed: 1, worldCenter: 35, worldSize: 70,
    poisByPW: { '0,0': pois(PAGE_ITEMS + 7), '-1,0': [], '1,0': pois(PAGE_ITEMS) },
  } as unknown as GenerationResult;
}

it.each([false, true])('matches the full worker and preserves snapshot pages (skip creatures %s)', async skip => {
  const { setSkipCreatures } = await import('../src/skip-creatures');
  setSkipCreatures(skip);
  const result = world(), source = result.poisByPW, pages = sharePOIPages(source);
  const controller = new AbortController();
  const feed = api.startMarkerFeed(result, controller.signal, pages);
  await assignPoiIds(source, controller.signal, feed);
  expect(messages.map(m => m.type)).toEqual(['start', 'group', 'group', 'group', 'finish']);
  expect(messages[0].streaming).toBe(true);
  const early = await api.buildMarkerIndex(result, controller.signal, pages);
  expect(workers.take).toHaveBeenCalledTimes(1);
  expect(workers.release).toHaveBeenCalledTimes(1);
  for (const [key, rows] of Object.entries(source)) {
    for (let offset = 0; offset < rows.length; offset += PAGE_ITEMS) {
      const slice = rows.slice(offset, offset + PAGE_ITEMS);
      expect(unpackGenerationPage(pages(key, offset), key, offset, slice.length)).toStrictEqual(slice);
    }
  }
  const ordinary = await api.buildMarkerIndex(result, controller.signal, sharePOIPages(source));
  expect(workers.take).toHaveBeenCalledTimes(2);
  expect(early.items).toStrictEqual(ordinary.items);
  expect(early.table!.references).toStrictEqual(ordinary.table!.references);
  expect(early.table!.coordinates).toStrictEqual(ordinary.table!.coordinates);
  expect(new Uint8Array(early.index.data)).toStrictEqual(new Uint8Array(ordinary.index.data));
  controller.abort();
  expect(terminate).not.toHaveBeenCalled();
});

it('retires a cancelled feed without returning partial work to the pool', async () => {
  const result = world(), pages = sharePOIPages(result.poisByPW);
  const controller = new AbortController();
  const feed = api.startMarkerFeed(result, controller.signal, pages);
  controller.abort();
  feed?.('0,0', 0);
  await Promise.resolve();
  expect(messages.map(m => m.type)).toEqual(['start']);
  expect(terminate).toHaveBeenCalledOnce();
  expect(workers.release).not.toHaveBeenCalled();
});

it.each([false, true])('joins out-of-order direct scans with the same marker order (skip %s)', async skip => {
  const { setSkipCreatures } = await import('../src/skip-creatures');
  setSkipCreatures(skip);
  const result = world(), groups = Object.entries(result.poisByPW);
  const pages = sharePOIPages(result.poisByPW);
  const controller = new AbortController();
  const scans = api.connectMarkerScans(result.seed, result.worldCenter, [0, -1, 1], controller.signal)!;
  await assignPoiIds(result.poisByPW, controller.signal);
  const send = (i: number) => {
    const [key, rows] = groups[i], packet = [];
    for (let offset = 0; offset < rows.length; offset += PAGE_ITEMS) packet.push(pages(key, offset));
    const port = scans.ports[i];
    port.onmessage = () => port.close();
    port.postMessage({ seed: result.seed, pw: parseInt(key), pages: packet, count: rows.length });
  };
  send(2);
  send(1);
  const feed = api.startMarkerFeed(result, controller.signal, pages, undefined, scans);
  scans.cancel(); // No longer owns the claimed worker.
  await assignPoiIds(result.poisByPW, controller.signal, feed);
  const ready = api.buildMarkerIndex(result, controller.signal, pages);
  send(0);
  const direct = await ready;
  expect(messages.map(m => m.type)).toEqual(['inputs', 'start', 'finish']);
  expect(workers.release).toHaveBeenCalledOnce();
  const reference = await api.buildMarkerIndex(result, controller.signal, sharePOIPages(result.poisByPW));
  expect(direct.items).toStrictEqual(reference.items);
  expect(direct.table!.references).toStrictEqual(reference.table!.references);
  expect(direct.table!.coordinates).toStrictEqual(reference.table!.coordinates);
  expect(new Uint8Array(direct.index.data)).toStrictEqual(new Uint8Array(reference.index.data));
  expect(terminate).not.toHaveBeenCalled();
  controller.abort();
});

it('retires an unclaimed scan worker when a same-seed request is superseded', () => {
  const controller = new AbortController();
  const scans = api.connectMarkerScans(1, 35, [0, 1, -1], controller.signal)!;
  controller.abort();
  expect(scans.claim()).toBeUndefined();
  scans.cancel();
  expect(terminate).toHaveBeenCalledOnce();
  expect(workers.release).not.toHaveBeenCalled();
  for (const port of scans.ports) port.close();
});

it('grows the typed table for dense groups and suppresses only portals overlapping real Dust targets', async () => {
  const { collectPortals } = await import('../src/portals/placements');
  const result = world(), signal = new AbortController().signal;
  const roots: POI[] = Array.from({ length: PAGE_ITEMS }, (_, i) => ({
    type: 'enemies', items: Array.from({ length: 5 }, (_, child) => ({
      type: 'entity', entity: child === 0 && i === 0 ? 'teleport_event' : 'sheep', x: i, y: 150,
    })), x: i, y: 150, biome: 'coalmine', originalBiome: 'vault', originalX: i + 512, originalY: 9000,
  }));
  // Child 0 is at +12 after horde projection. Eight pixels is inclusive.
  for (const x of [20, 20.25, 60, 80])
    roots.push({ type: 'entrance', item: 'buried_eye_teleporter', x, y: 150 });
  roots.push({ type: 'item', item: 'hourglass_chamber', x: 60, y: 150, clickOnly: true });
  roots.push({ type: 'item', item: 'spell', spell: 'LIGHT_BULLET', x: 80, y: 150, name: 'Moon' });
  api.getAtlas()![api.resolveSpellKey('LIGHT_BULLET')] = { ...sprite, ox: 3, oy: 21 };
  result.poisByPW = { '-1,0': roots };
  const expectedPortals = collectPortals(result);
  const pages = sharePOIPages(result.poisByPW);
  const feed = api.startMarkerFeed(result, signal, pages);
  await assignPoiIds(result.poisByPW, signal, feed);
  const streamed = await api.buildMarkerIndex(result, signal, pages);
  expect(messages.find(m => m.type === 'finish').portals).toEqual(expectedPortals);
  expect(streamed.items.filter(item => item.poi.item === 'portal').map(item => item.osdX)).toEqual([20.25, 80]);
  expect(streamed.items[1].poi.id).toBe(roots[0].items[1].id);
  expect(collectPortals(result)).toEqual(expectedPortals);
  const ordinary = await api.buildMarkerIndex(result, signal, sharePOIPages(result.poisByPW));
  for (const [a, b] of [[streamed.index.data, ordinary.index.data],
    [streamed.table!.coordinates.buffer, ordinary.table!.coordinates.buffer],
    [streamed.table!.references.buffer, ordinary.table!.references.buffer]]) {
    expect(Buffer.compare(Buffer.from(a), Buffer.from(b))).toBe(0);
  }
  expect(streamed.table!.sprites).toStrictEqual(ordinary.table!.sprites);
});

it('rebuilds when the user changes creature visibility before adoption', async () => {
  const result = world(), pages = sharePOIPages(result.poisByPW);
  const controller = new AbortController();
  const feed = api.startMarkerFeed(result, controller.signal, pages);
  await assignPoiIds(result.poisByPW, controller.signal, feed);
  await vi.waitFor(() => expect(workers.release).toHaveBeenCalledOnce());
  const { setSkipCreatures } = await import('../src/skip-creatures');
  setSkipCreatures(true);
  const projection = await api.buildMarkerIndex(result, controller.signal, pages);
  expect(workers.take).toHaveBeenCalledTimes(2);
  expect(projection.items.some(item => item.poi.type === 'entity')).toBe(false);
  expect(projection.items.some(item => item.poi.item === 'heart')).toBe(true);
});

it('retries a feed that did not receive every group in order', async () => {
  const result = world(), pages = sharePOIPages(result.poisByPW);
  const controller = new AbortController();
  const feed = api.startMarkerFeed(result, controller.signal, pages);
  feed?.('1,0', 0);
  await assignPoiIds(result.poisByPW, controller.signal);
  const value = await api.buildMarkerIndex(result, controller.signal, pages);
  expect(terminate).toHaveBeenCalledOnce();
  expect(workers.take).toHaveBeenCalledTimes(2);
  expect(workers.release).toHaveBeenCalledOnce();
  expect(value.items.length).toBeGreaterThan(512);
});
