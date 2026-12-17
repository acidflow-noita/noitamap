import { afterEach, expect, it, vi } from 'vitest';
import { assignPoiIds } from '../src/telescope/poi-ids';
import { limitMainWorldPOIs } from '../src/telescope/world-coverage';
import { getAllPOIsFlat } from '../src/telescope/poi-inventory';
import type { GenerationResult } from '../src/telescope/telescope-adapter';

afterEach(() => vi.unstubAllGlobals());

it('limits fixed Essence Eaters to the main world without renumbering other POIs', async () => {
  const records = [12569, 23783, -23783, 48925, -6883, 29469, -43235]
    .map(x => ({ type: 'item', item: 'essence_eater', x, y: 16 }));
  records.push({ type: 'item', item: 'book', x: 40, y: 50 });
  const world = { worldSize: 70, poisByPW: { '0,0': records } };
  await assignPoiIds(world.poisByPW, new AbortController().signal);
  const full = getAllPOIsFlat(world);
  const view = { ...world, poisByPW: { ...world.poisByPW } };
  limitMainWorldPOIs(view);
  const flat = getAllPOIsFlat(view);
  expect(flat.map(p => p.x)).toEqual([12569, -6883, 40]);
  expect(flat.map(p => p.id)).toEqual([full[0].id, full[4].id, full[7].id]);
  expect(records).toHaveLength(8);
  expect(view.poisByPW['0,0']).toHaveLength(3);
  limitMainWorldPOIs(view);
  expect(getAllPOIsFlat(view)).toEqual(flat);
});

function setScreen(width: number, stored?: string) {
  vi.resetModules();
  vi.stubGlobal('window', { matchMedia: () => ({ matches: width <= 768 }) });
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => key === 'noitamap-skip-creatures' ? stored ?? null : null,
  });
}

it.each([390, 768, 1280])('keeps creature visibility independent of light mode at %i px', async width => {
  setScreen(width);
  const { isLightMode } = await import('../src/light-mode');
  const { isSkipCreatures } = await import('../src/skip-creatures');
  expect(isLightMode()).toBe(width <= 768);
  expect(isSkipCreatures()).toBe(false);
});

it.each(['0', '1'])('honours a saved creature preference of %s on phones', async stored => {
  setScreen(390, stored);
  const { isSkipCreatures } = await import('../src/skip-creatures');
  expect(isSkipCreatures()).toBe(stored === '1');
});

it('keeps the map and its creature switch usable when storage is denied', async () => {
  setScreen(390);
  const deny = () => { throw new Error('Storage blocked'); };
  vi.stubGlobal('localStorage', { getItem: deny, setItem: deny });
  const { isSkipCreatures, setSkipCreatures } = await import('../src/skip-creatures');
  expect(isSkipCreatures()).toBe(false);
  setSkipCreatures(true);
  expect(isSkipCreatures()).toBe(true);
});

it('indexes tap targets for the same enemy and prop IDs as the main-world inventory', async () => {
  setScreen(390);
  const sprite = { x: 0, y: 0, w: 14, h: 22 };
  vi.stubGlobal('fetch', async () => Response.json({ 'enemy:miner_weak': sprite, 'enemy:ghost_crystal': sprite }));
  const { buildMarkerIndex } = await import('../src/telescope/poi-spatial-index');
  const result = {
    seed: 1, worldCenter: 35, worldSize: 70,
    poisByPW: { '0,0': [
      { type: 'enemies', x: 100, y: 120, items: [{ type: 'entity', entity: 'miner_weak', x: 100, y: 120 }] },
      { type: 'props', x: 400, y: 420, items: [{ type: 'entity', entity: 'ghost_crystal', x: 400, y: 420 }] },
    ] },
  } as unknown as GenerationResult;
  await assignPoiIds(result.poisByPW, new AbortController().signal);
  const data = await buildMarkerIndex(result);
  const inventory = getAllPOIsFlat(result);
  expect(inventory).toHaveLength(2);
  for (const poi of inventory) {
    const x = poi.worldX - data.originX, y = poi.worldY - data.originY;
    const hits = data.index.search(x - 20, y - 20, x + 20, y + 20);
    expect(hits.map(index => data.items[index].poi.id)).toContain(poi.id);
  }
});
