import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { afterEach, expect, it, vi } from 'vitest';
import { addBakedDZIsToOSD, clipPriorBosses, type BakedDziPlacement } from '../src/telescope/baked-dzi-loader';
import { creatureArchive, decodeCreatureTiles } from '../src/telescope/legacy-creature-tiles';
import catalog from '../src/telescope/legacy-creatures/index.json';
import { projectMarkerGroup } from '../src/telescope/marker-projection';
import atlas from '../src/data/atlas.json';

afterEach(() => vi.unstubAllGlobals());

it('moves the Eye Room and Rainbow Cloud cards without replacing unrelated artwork on Daily 1783089203', () => {
  const bytes = gunzipSync(readFileSync('src/telescope/legacy-creatures/21fc13f0e58c.bin'));
  const repair = decodeCreatureTiles(Uint8Array.from(bytes).buffer, true);
  const ctx = createCanvas(516, 516).getContext('2d') as unknown as CanvasRenderingContext2D;
  const at = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data];
  // First Eye Room spawn (-3992,5380) drops 14 pixels. The second
  // sample is a translucent card edge after a WebP-to-canvas round trip.
  ctx.fillStyle = '#5a2323';
  ctx.fillRect(106, 245, 1, 1);
  ctx.fillStyle = '#40a1f357';
  ctx.fillRect(360, 277, 1, 1);
  ctx.fillStyle = '#00ffff';
  ctx.fillRect(106, 246, 1, 1);
  repair.apply(17, 27, 72, ctx);
  expect(at(106, 245)).toEqual([0, 0, 0, 0]);
  expect(at(360, 277)).toEqual([0, 0, 0, 0]);
  expect(at(106, 246)).toEqual([0, 255, 255, 255]);
  expect(at(106, 274)).toEqual([90, 35, 35, 255]);
  // The cloud's card moves from y=-2851 to -2808.
  ctx.clearRect(0, 0, 516, 516);
  ctx.fillStyle = '#2d3a72';
  ctx.fillRect(337, 206, 1, 1);
  repair.apply(17, 7, 56, ctx);
  expect(at(337, 206)).toEqual([0, 0, 0, 0]);
  expect(at(337, 264)).toEqual([45, 58, 114, 255]);
});

it('aligns short, long and Vault pedestal wands with the measured neutral hover on seed 1783089203', async () => {
  // Developer build. These pickups rotate -pi/2 around their grip, with
  // a two-pixel hover on either side of the Y recorded by Telescope.
  const wands = [
    { x: 220, y: 443, sprite: 'wand_0324', grip: { x: 1, y: 4 } },
    { x: 1310, y: 153, sprite: 'wand_0830', grip: { x: 2, y: 5 } },
    { x: 650, y: 9626, sprite: 'wand_0413', grip: { x: 1, y: 3 } },
  ].map((w, i) => ({ ...w, type: 'wand', id: 'original-' + i }));
  const markers = await projectMarkerGroup(wands, 0, 35, atlas, false);
  expect(markers.map(m => m.osdY - m.h / 2)).toEqual([432, 136, 9600]);
  expect(markers.map(m => m.poi.id)).toEqual(wands.map(w => w.id));
  expect(markers.map(m => m.poi.y)).toEqual([443, 153, 9626]);
});

it.each([
  ['21fc13f0e58cb69800ce124e40e01b4676f095e0e04fe06ef3031cb49c3f0c21', 36, 80, 140, 387, '#141614', [99, 102, 72, 255]],
  ['ae66001677bc0d4e08505ac6aaf772f0855c608eb959eb0e71a9acaa21347984', 33, 69, 186, 81, '#2d566b', [113, 222, 105, 255]],
] as const)('moves the archived wand without cutting a hole into its pedestal (%s)', async (hash, x, y, u, v, bg, stone) => {
  const archive = catalog[hash];
  const p: BakedDziPlacement = {
    pw: 0, x: -17920, y: -31744, width: 35840, bust: 'archive', dziUrl: 'map.dzi',
    publication: JSON.stringify([archive.renderId]),
    tileIndex: { width: 35840, height: 73728, sha256: hash, tileSize: 512, url: 'old.index' },
  };
  expect(creatureArchive({ ...p, publication: '"unrelated"' })).toBeUndefined();
  expect(creatureArchive({ ...p, tileIndex: { ...p.tileIndex!, sha256: 'new' } })).toBeUndefined();
  const file = readFileSync('src/telescope/legacy-creatures/' + archive.file);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(Uint8Array.from(file))));
  const item = { source: { dimensions: { x: 35840, y: 73728 }, maxLevel: 17, tileOverlap: 2,
    getLevelScale: (level: number) => 2 ** (level - 17), getTileWidth: () => 512, getTileHeight: () => 512 } };
  const addHandler = vi.fn();
  addBakedDZIsToOSD({
    addHandler, tileCache: { getLoadedTilesFor: () => [] },
    addTiledImage: ({ success }: any) => success({ item }),
  }, [p]);
  clipPriorBosses([p], []); // No live foreground sprite is needed.
  await vi.waitFor(() => expect(addHandler).toHaveBeenCalledOnce());
  const ctx = createCanvas(516, 516).getContext('2d');
  // Original pixels from the published WebPs, including two pixels of
  // overlap. A foreign colour over the old sprite must remain untouched.
  ctx.fillStyle = bg;
  ctx.fillRect(u, v, 1, 1);
  ctx.fillStyle = '#7fb717';
  ctx.fillRect(u, v + 32, 1, 1);
  ctx.fillStyle = '#00ffff';
  ctx.fillRect(u, v + 31, 1, 1);
  const event = { tile: { x, y, level: 17 }, tiledImage: item, getData: () => ctx, setData: vi.fn(), outdated: () => false };
  for (let i = 0; i < 2; i++) {
    await addHandler.mock.calls[0][1](event);
    expect([...ctx.getImageData(u, v, 1, 1).data]).toEqual([255, 255, 254, 255]);
    expect([...ctx.getImageData(u, v + 32, 1, 1).data]).toEqual(stone);
    expect([...ctx.getImageData(u, v + 31, 1, 1).data]).toEqual([0, 255, 255, 255]);
  }
});
