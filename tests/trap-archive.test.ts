import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createTrapReader } from '../src/telescope/trap-archive';
import { snapshotRenderIds } from '../src/telescope/baked-placements';

const catalog = JSON.parse(readFileSync('src/telescope/legacy-traps.json', 'utf8'));
const readTrapArchive = createTrapReader(catalog);

const daily = 'regular-491315506-full-pixel-v21-instant-gold-cavern-a6b55f3862780aca-cpu';
const previous = 'regular-494368878-full-pixel-v21-instant-gold-cavern-a6b55f3862780aca-cpu';
const ng = 'ng-plus-491315506-full-pixel-v21-instant-gold-cavern-c24fd5cb3e46f908-cpu';
const previousNg = 'ng-plus-494368878-full-pixel-v21-instant-gold-cavern-c24fd5cb3e46f908-cpu';

it('recovers only explicit render IDs from older Daily cache entries', () => {
  const publication = JSON.stringify([0, -1, 1].map(pw =>
    JSON.stringify(['normal', 0, 491315506, pw, 'map.dzi', daily, 'timestamp'])));
  expect(snapshotRenderIds(publication)).toEqual([daily]);
  expect(snapshotRenderIds()).toBeUndefined();
  expect(snapshotRenderIds('491315506')).toBeUndefined();
  expect(snapshotRenderIds('bad data')).toBeUndefined();
});

it('fills just the five open columns between the Crypt wall and the arrow faces', () => {
  const read = readTrapArchive(daily)!;
  for (const y of [11782, 11832]) {
    const mask = read(1421, y)!;
    const row = Array.from({ length: 20 }, (_, x) => {
      const i = 10 * 20 + x;
      return (mask[i >> 3] >> (i & 7)) & 1;
    });
    expect(row.join('')).toBe('00000111110000000000');
  }
  expect(read(1080, 10852)).toEqual(new Uint8Array(50));
  expect(read(1420, 11782)).toBeUndefined();
  expect(readTrapArchive(previous)!(1421, 11782)).toBeUndefined();
  expect(readTrapArchive(ng)!(-53684, 14362)).toHaveLength(50);
  expect(readTrapArchive(daily + '-rebaked')).toBeUndefined();
  expect(readTrapArchive('constructor')).toBeUndefined();
});

// Reference digests of the original material probes, sorted by absolute X/Y.
// Hash the decoded masks so dictionary order and compression can change.
it.each([
  [daily, 1542, 'd81104ae2cc073982c8bec59bcb18f8d6ab8144f150cbc91b7e97414800bdfd8'],
  [previous, 1460, '9f8c9babf804e41b9c8f325e5a72ae806551dfc7b0d4505e2c6eff34057e231b'],
  [ng, 1400, 'c8cb284eed1db70082f301444dce1a35ac7b47711a1fc4abdddd047222c7c4b2'],
  [previousNg, 1509, '8af5aa8553b521543cbcc8e8bd7fcd315c4cc36b2ce155247ab5b9e416f4890a'],
] as const)('reproduces every archived air mask for %s', (id, count, expected) => {
  const read = readTrapArchive(id)!;
  const points = Object.keys(catalog.positions[id]).map(key => key.split(',').map(Number));
  expect(points).toHaveLength(count);
  const digest = createHash('sha256');
  const anchor = Buffer.alloc(6);
  for (const [x, y] of points.sort(([x, y], [u, v]) => x - u || y - v)) {
    anchor.writeIntLE(x, 0, 3);
    anchor.writeIntLE(y, 3, 3);
    digest.update(anchor).update(read(x, y)!);
  }
  expect(digest.digest('hex')).toBe(expected);
});
