import { createHash } from 'node:crypto';
import { createCanvas } from '@napi-rs/canvas';
import { expect, it, vi } from 'vitest';
import archives from '../src/telescope/legacy-chasm-tiles.json';
import { createPhysicsTileRepair, legacyChasmPatches } from '../src/telescope/legacy-physics-tiles';

function fixture(archive: typeof archives[number]) {
  const { pw, x, width, origins: [origin], bust, publication, index } = archive;
  const height = 73728;
  const source = { dimensions: { x: width, y: height }, maxLevel: 17, tileOverlap: 2,
    getLevelScale: (level: number) => 2 ** (level - 17), getTileWidth: () => 512, getTileHeight: () => 512 };
  const tileIndex = { url: origin + '/tile-hashes-' + index + '.bin', width, height, tileSize: 512, sha256: index };
  return { source, at: { pw, x, y: -31744, width, dziUrl: origin + '/map.dzi', publication, bust, tileIndex } };
}

it('leaves a new publication, a different origin or a changed tile grid untouched', () => {
  for (const archive of archives) {
    const { source, at } = fixture(archive);
    const { tileIndex } = at;
    for (const change of [
      { publication: undefined }, { publication: at.publication + '!' }, { bust: at.bust + '!' },
      { tileIndex: undefined }, { tileIndex: { ...tileIndex, sha256: '0'.repeat(64) } },
      { tileIndex: { ...tileIndex, url: 'https://other.invalid/index.bin' } },
      { dziUrl: 'https://other.invalid/map.dzi' }, { pw: at.pw + 1 }, { x: at.x + 1 }, { y: at.y - 1 },
    ]) expect(legacyChasmPatches(source, { ...at, ...change })).toBeUndefined();
    expect(legacyChasmPatches({ ...source, tileOverlap: 1 }, at)).toBeUndefined();
    expect(legacyChasmPatches({ ...source, maxLevel: 18 }, at)).toBeUndefined();
  }
});

it('allows only an unchanged NG+1 Daily promoted to the previous slot', () => {
  const daily = 'https://ng-plus-daily-right.acidflow.stream';
  const previous = 'https://ng-plus-previous-daily-right.acidflow.stream';
  const { source, at } = fixture(archives.find(a => a.origins[0] === daily)!);
  const promoted = { ...at, dziUrl: previous + '/map.dzi',
    tileIndex: { ...at.tileIndex, url: at.tileIndex.url.replace(daily, previous) } };
  expect(legacyChasmPatches(source, promoted)).toEqual(legacyChasmPatches(source, at));
  expect(legacyChasmPatches(source, { ...promoted, tileIndex: at.tileIndex })).toBeUndefined();
  expect(legacyChasmPatches(source, { ...promoted, dziUrl: at.dziUrl })).toBeUndefined();
  expect(legacyChasmPatches(source, { ...promoted, publication: at.publication + '!' })).toBeUndefined();
  const older = 'ng-plus-674809122-full-pixel-v21-instant-gold-cavern-caaee97d970ce8a6-cpu';
  const identity = JSON.parse(at.publication);
  identity[5] = older;
  expect(legacyChasmPatches(source, { ...promoted, publication: JSON.stringify(identity) })).toBeUndefined();
  expect(archives).toHaveLength(1);
});

it('restores exact opaque texels at all levels and both sides of the overlap without fetching finer tiles', async () => {
  const signature = [];
  let affected = 0, touched = 0;
  const read = vi.fn(async (): Promise<never> => { throw new Error('unexpected tile request'); });
  for (const archive of archives) {
    const { source, at } = fixture(archive);
    const colors = legacyChasmPatches(source, at)!;
    const repair = createPhysicsTileRepair(source, at, [], read, colors);
    for (let level = 17; level >= 0; level--) {
      const rows = [];
      for (const patch of colors.get(level) ?? []) {
        for (let i = 0; i < patch.rgb.length; i += 6) {
          const rgb = [...patch.rgb.slice(i, i + 6)];
          if (!rgb.some(Boolean)) continue;
          const x = patch.x + i / 6 % patch.w, y = patch.y + Math.floor(i / 6 / patch.w);
          rows.push({ x, y, from: [...rgb.slice(0, 3), 255], to: [...rgb.slice(3), 255] });
        }
      }
      for (const r of rows.sort((a, b) => a.y - b.y || a.x - b.x))
        signature.push([archive.index, level, r.x, r.y, ...r.from, ...r.to]);
      const w = Math.ceil(source.dimensions.x * source.getLevelScale(level));
      const h = Math.ceil(source.dimensions.y * source.getLevelScale(level));
      for (let y = 0; y * 512 < h; y++) for (let x = 0; x * 512 < w; x++) {
        if (!repair.affected(level, x, y)) continue;
        const left = Math.max(0, x * 512 - 2), top = Math.max(0, y * 512 - 2);
        const width = Math.min(w, x * 512 + 514) - left, height = Math.min(h, y * 512 + 514) - top;
        const ctx = createCanvas(width, height).getContext('2d') as unknown as CanvasRenderingContext2D;
        const before = ctx.createImageData(width, height), after = ctx.createImageData(width, height);
        before.data.fill(255);
        after.data.fill(255);
        let last = -1;
        for (const row of rows) {
          const i = row.x - left, j = row.y - top;
          if (i < 0 || i >= width || j < 0 || j >= height) continue;
          last = 4 * (j * width + i);
          before.data.set(row.from, last);
          after.data.set(row.to, last);
          touched++;
        }
        expect(last).toBeGreaterThanOrEqual(0);
        const matches = (image: ImageData) =>
          Buffer.from(ctx.getImageData(0, 0, width, height).data).equals(Buffer.from(image.data));
        // Even a one-channel mismatch prevents a partial repair.
        before.data[last] ^= 1;
        ctx.putImageData(before, 0, 0);
        await repair.apply(level, x, y, ctx);
        expect(matches(before)).toBe(true);
        before.data[last] ^= 1;
        ctx.putImageData(before, 0, 0);
        await repair.apply(level, x, y, ctx);
        await repair.apply(level, x, y, ctx);
        expect(matches(after)).toBe(true);
        affected++;
      }
    }
  }
  expect(read).not.toHaveBeenCalled();
  expect([affected, touched, signature.length]).toEqual([9, 128, 120]);
  // Independent native replay and the original published WebPs, ordered by
  // archive then descending level and source pixel row/column.
  expect(createHash('sha256').update(JSON.stringify(signature)).digest('hex'))
    .toBe('912bc87d6d4c96d2f5deac8859cd5444ff3fb9dbf8b9ce44e5b9421320ec443f');
});
