import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import definitions from '../src/data/tilesources.json';
import { prepareRegularOverviews, regularBase, seedRegularOverview } from '../src/regular-background/overview';
import { protectTileContinuity } from '../src/osd-tile-continuity';

const regular = definitions['dynamic-main-branch'];

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup() {
  const pending: any[] = [];
  vi.useFakeTimers();
  vi.stubGlobal('OpenSeadragon', { now: Date.now });
  const canvases: { ctx: { drawImage: ReturnType<typeof vi.fn> }; canvas: EventTarget }[] = [];
  vi.stubGlobal('document', { createElement: () => {
    const ctx = { drawImage: vi.fn() }, canvas = new EventTarget();
    canvases.push({ ctx, canvas });
    return Object.assign(canvas, { getContext: () => ctx });
  } });
  vi.stubGlobal('Image', class {
    naturalWidth = 142;
    naturalHeight = 288;
    set src(_url: string) { pending.push(this); }
  });
  const viewer = { forceRedraw: vi.fn(), world: { getIndexOfItem: () => 1 } };
  const items = regular.map(entry => {
    const image = JSON.parse(entry.dziContent).Image;
    const tile = { x: 0, y: 0, level: 9, exists: true, loading: false, loaded: false, opacity: 1,
      bounds: { x: 0, y: 0, width: 1, height: 2 } };
    const source = {
      tilesUrl: entry.url.replace('.dzi', '_files/'), width: +image.Size.Width, height: +image.Size.Height,
      minLevel: 9, maxLevel: 17, getNumTiles: () => ({ x: 1, y: 1 }), getClosestLevel: () => 9,
      getPixelRatio: (n: number) => ({ x: 2 ** (12 - n) }),
    };
    const top = { level: 12, tile: { opacity: 1, level: 12, bounds: { x: 0, y: 0, width: 1, height: 1 } } };
    const item = { source, tile, tilesMatrix: { 9: [[tile]] }, viewer,
      _getTile: () => tile, _tryFindTileCacheRecord: () => false, _loadTile: vi.fn(), _positionTile: vi.fn(),
      _setTileLoaded: vi.fn(() => { tile.loading = false; tile.loaded = true; }),
      opacity: 1, blendTime: 0, minPixelRatio: 0.5, _scaleSpring: { current: { value: 1 } },
      viewport: { deltaPixelsFromPointsNoRotate: (p: unknown) => p, pixelFromPoint: () => ({}), getCenter: () => ({}) },
      getDrawArea: () => ({ getBoundingBox: () => tile.bounds }),
      top, blend: 0, getTilesToDraw() { this.blend = this.blendTime; return [top]; },
    };
    protectTileContinuity(item);
    return item;
  });
  prepareRegularOverviews(items.map(({ source }) => ({ tileSource: source })));
  pending[2].naturalWidth = 140;
  return { items, pending, canvases };
}

it('restores cleared overview pixels before requesting another display frame', async () => {
  const { items, pending, canvases } = setup();
  const right = items[2];
  seedRegularOverview(right, regular[2].versionHint);
  pending[2].onload();
  await vi.advanceTimersByTimeAsync(5);
  const { canvas, ctx } = canvases[0];
  canvas.dispatchEvent(new Event('contextrestored'));
  expect(ctx.drawImage).toHaveBeenCalledTimes(2);
  expect(ctx.drawImage).toHaveBeenLastCalledWith(pending[2], 0, 0);
  expect(right.viewer.forceRedraw).toHaveBeenCalledOnce();
  right.tilesMatrix[9] = [];
  canvas.dispatchEvent(new Event('contextrestored'));
  expect(ctx.drawImage).toHaveBeenCalledTimes(2);
});

it('uses the published level-nine bytes at their exact DZI dimensions', () => {
  const digests: Record<string, string> = {
    left: '2e3bc631f184f2df6b52ad483a9bdc5d2016511349115c276b43c6cb4ceb5296',
    middle: 'f2d46b3f1d7f2869e3b7e17a846149b9f6cde7b2748f6994fc2d819d66cce661',
    right: '5a92cb37ed623ccc3375f6875d4744b539ae998cae6065ca66df76a61b6bfce2',
  };
  for (const [side, digest] of Object.entries(digests)) {
    const data = readFileSync(new URL('../src/regular-background/overview/' + side + '.webp', import.meta.url));
    expect(createHash('sha256').update(data).digest('hex')).toBe(digest);
  }
});

it('shows every world in the same draw even when the right overview finishes last and only its top detail exists', async () => {
  const { items, pending } = setup();
  const sky = { ...items[0], source: { ...items[0].source, __seededSkyOverview: true },
    getTilesToDraw: () => [{ level: 12, tile: { ...items[0].tile, level: 12 } }] };
  protectTileContinuity(sky);
  for (const [i, item] of items.entries()) expect(seedRegularOverview(item, regular[i].versionHint)).toBe(true);
  pending[0].onload(); pending[1].onload();
  await vi.advanceTimersByTimeAsync(10);
  expect(sky.getTilesToDraw()).toHaveLength(0);
  expect(items.map(i => i.getTilesToDraw().length)).toEqual([0, 0, 0]);
  pending[2].onload();
  await vi.advanceTimersByTimeAsync(10);
  expect(sky.getTilesToDraw()).toHaveLength(1);
  for (const item of items) {
    expect(item.getTilesToDraw().map(t => t.level)).toEqual([9, 12]);
    expect(item._loadTile).not.toHaveBeenCalled();
    expect(item._setTileLoaded).toHaveBeenCalledOnce();
  }
});

it('only blends a late desktop background after navigating away from a complete view', async () => {
  const { items, pending } = setup();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('navigator', { maxTouchPoints: 0 });
  let moving = true, reduce = false;
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: reduce && q.includes('reduced-motion') }));
  for (const [i, item] of items.entries()) {
    seedRegularOverview(item, regular[i].versionHint);
    pending[i].onload();
  }
  await vi.advanceTimersByTimeAsync(5);
  const item = items[1];
  Object.assign(item.source, { __staticBackground: true });
  Object.assign(item.viewer, { isAnimating: () => moving });
  function draw(height: number, motion: boolean) {
    item.top.tile.bounds.height = height;
    moving = motion;
    item.getTilesToDraw();
    expect(item.blendTime).toBe(0);
    return item.blend;
  }
  expect(draw(1, true)).toBe(0);
  expect(draw(2, false)).toBe(0); // first complete frame
  expect(draw(1, true)).toBe(0);
  Object.assign(item, { lastDrawn: [{ tile: { blendStart: Date.now(), opacity: 1 } }] });
  expect(draw(1, false)).toBe(0); // already-sharp pixels must not dim
  vi.advanceTimersByTime(100);
  expect(draw(2, false)).toBeGreaterThan(0);
  expect(draw(2, false)).toBe(0);
  reduce = true;
  expect(draw(1, true)).toBe(0);
  expect(draw(2, false)).toBe(0);
});

it('rejects a different publication and drops a late decode after reset', async () => {
  const { items, pending } = setup();
  expect(seedRegularOverview(items[0], 'other')).toBe(false);
  expect(items[0].tile.loading).toBe(false);
  expect(seedRegularOverview(items[2], regular[2].versionHint)).toBe(true);
  items[2].tilesMatrix[9] = [];
  pending[2].onload();
  await vi.advanceTimersByTimeAsync(1100);
  expect(regularBase(items[2])).toBeUndefined();
  expect(items[2]._setTileLoaded).not.toHaveBeenCalled();
  expect(items[2]._loadTile).not.toHaveBeenCalled();
});

it('releases all layers if one source never attaches to the viewer', async () => {
  const { items, pending } = setup();
  seedRegularOverview(items[0], regular[0].versionHint);
  pending[0].onload();
  await vi.advanceTimersByTimeAsync(10);
  expect(items[0].getTilesToDraw()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1000);
  expect(items[0].viewer.forceRedraw).toHaveBeenCalledOnce();
  expect(items[0].getTilesToDraw().map(t => t.level)).toEqual([9, 12]);
});

it('releases the normal loader on an invalid image, decode error or timeout', async () => {
  const { items, pending } = setup();
  for (const [i, item] of items.entries()) seedRegularOverview(item, regular[i].versionHint);
  pending[1].naturalWidth = 1;
  pending[0].onerror(); pending[1].onload();
  await vi.advanceTimersByTimeAsync(1100);
  pending[2].onload();
  await vi.advanceTimersByTimeAsync(1);
  for (const item of items) {
    expect(item._setTileLoaded).not.toHaveBeenCalled();
    expect(item._loadTile).toHaveBeenCalledOnce();
    expect(regularBase(item)).toBeUndefined();
  }
});
