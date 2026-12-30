import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { solve } from '../src/liquids/simulation/solver';
import { previewPages, STATIC_WET_FLAG } from '../src/liquids/simulation/pages';
import { STATIC_AIR } from '../src/liquids/simulation/boundary';
import { MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { powderKinds } from '../src/liquids/simulation/powder';
import { settle } from '../src/liquids/simulation/settle';
import movement from '../src/telescope/material-movement.json';

const bounds = { x: -51, y: 2013, width: 64, height: 32 };
const kind = Uint8Array.of(0, 1, 2, 3, 4);
const air = 1, wall = 2, powder = 3, liquid = 4;
const at = (x: number, y: number) => y * bounds.width + x;

afterEach(() => { vi.unstubAllGlobals(); });

it('settles loose grains and liquids on separate shelves and freezes protected deposits', async () => {
  const bytes = await readFile(new URL('../src/liquids/simulation/kernel.wasm', import.meta.url));
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const cells = new Uint16Array(bounds.width * bounds.height).fill(air);
  for (let y = 1; y < 31; y++) {
    for (const x of [2, 23, 44, 61]) cells[at(x, y)] = wall;
    if (y === 26) cells.fill(wall, at(2, y), at(61, y));
    if (y >= 5 && y < 11) {
      cells.fill(powder, at(10, y), at(15, y));
      cells.fill(liquid, at(31, y), at(36, y));
      cells.fill(powder, at(51, y), at(56, y));
    }
  }
  cells[at(54, 11)] = 0;
  const edits = (await solve(cells, bounds, bounds, kind, air))!;
  expect(edits.length).toBeGreaterThan(0);
  const pages = previewPages(bounds, edits)!;
  const result = cells.slice();
  for (let i = 0; i < cells.length; i++) {
    const x = i % 64, y = i >> 6;
    const page = pages[(y >> 4) * 4 + (x >> 4)];
    const code = page && pages[6 * 2048 + (page - 1) * 256 + (y & 15) * 16 + (x & 15)];
    if (code) result[i] = code;
    if (x >= 44 || cells[i] === wall) expect(result[i]).toBe(cells[i]);
  }
  expect(result.filter(c => c === powder)).toHaveLength(60);
  expect(result.filter(c => c === liquid)).toHaveLength(30);
  expect(result.slice(at(3, 25), at(23, 25)).filter(c => c === powder).length).toBeGreaterThan(5);
  expect(result.slice(at(24, 25), at(44, 25)).every(c => c === liquid)).toBe(true);
  expect(result[at(10, 5)]).toBe(air);
  expect(cells[at(10, 5)]).toBe(powder);
  const dry = (await solve(cells, bounds, bounds, powderKinds(kind), air))!;
  expect(Array.from(dry)).toEqual(Array.from(edits).filter(word => (word & 63) < 23));
  expect(kind[liquid]).toBe(4);
});

it('drops a detached wet grain after drainage and preserves a clump touching solid terrain', async () => {
  const bytes = await readFile(new URL('../src/liquids/simulation/kernel.wasm', import.meta.url));
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const box = { x: 0, y: 0, width: 16, height: 24 };
  const cells = new Uint16Array(16 * 24).fill(air);
  for (let y = 0; y < 24; y++) cells[y * 16] = cells[y * 16 + 15] = wall;
  cells.fill(wall, 23 * 16);
  cells[4 * 16 + 7] = powder;
  cells.fill(liquid, 5 * 16 + 6, 5 * 16 + 9);
  cells[6 * 16 + 6] = liquid;
  for (const support of [air, wall, 0]) {
    cells[3 * 16 + 8] = support;
    const result = cells.slice();
    for (const word of (await solve(cells, box, box, kind, air))!) result[word & 0x3fffff] = word >>> 22;
    expect(result.filter(v => v === powder)).toHaveLength(1);
    expect(result.filter(v => v === liquid)).toHaveLength(4);
    expect(result[4 * 16 + 7]).toBe(support === air ? air : powder);
    if (support === air) expect(result[21 * 16 + 7]).toBe(powder);
  }

  // A neighboring region can exhaust the body limit after this spill.
  // It must not put the same clump back in midair when panning.
  const busy = { ...box, height: box.height + 320 }, offset = 320 * box.width;
  const padded = new Uint16Array(busy.height * box.width).fill(wall);
  for (let y = 1; y < 319; y += 2) for (let x = 1; x < 15; x += 2) padded[y * 16 + x] = powder;
  cells[3 * 16 + 8] = air;
  padded.set(cells, offset);
  const partial = vi.fn();
  const edits = (await solve(padded, busy, busy, kind, air, partial))!;
  expect(partial).toHaveBeenCalledOnce();
  expect(edits).toContain((air << 22) | (offset + 4 * 16 + 7));
  expect(edits).toContain((powder << 22) | (offset + 21 * 16 + 7));
});

it('drains a liquid resting on a loose bank without splitting an oversized adjacent deposit', async () => {
  const bytes = await readFile(new URL('../src/liquids/simulation/kernel.wasm', import.meta.url));
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const box = { ...bounds, width: 256, height: 256 };
  const cells = new Uint16Array(box.width * box.height).fill(air);
  for (let y = 4; y < 200; y++) cells.fill(powder, y * 256 + 60, y * 256 + 240);
  for (let y = 1; y < 254; y++) cells[y * 256 + 48] = wall;
  cells.fill(wall, 252 * 256);
  const bank = 36 * 256 + 20;
  cells[bank] = powder;
  cells[bank - 256] = liquid;
  const edits = (await solve(cells, box, box, kind, air))!;
  const settled = cells.slice();
  for (const word of edits) settled[word & 0x3fffff] = word >>> 22;
  expect(edits.every(word => (word & 255) < 48)).toBe(true);
  expect([settled[bank], settled[bank - 256]]).toEqual([air, air]);
  expect(settled.slice(251 * 256, 251 * 256 + 48)).toContain(liquid);

  // A loose wedge cantilevers over the left edge of the wet shelf.
  // Once it slumps, some of the reservoir must reach the lower floor.
  const slope = { x: 0, y: 0, width: 48, height: 34 };
  const wedge = new Uint16Array(48 * 34).fill(air);
  for (let y = 0; y < 34; y++) wedge[y * 48 + 2] = wedge[y * 48 + 45] = wall;
  for (let y = 4; y < 12; y++) {
    const right = 30 + Math.floor((y - 4) * 0.7);
    const row = y * 48;
    wedge.fill(powder, row + 28 - Math.floor((y - 4) * 0.65), row + right);
    if (y >= 5) wedge.fill(wall, row + 42, row + 44);
    if (y >= 6) wedge.fill(liquid, row + right, row + 42);
  }
  wedge.fill(wall, 12 * 48 + 26, 12 * 48 + 44);
  wedge.fill(wall, 31 * 48 + 3, 31 * 48 + 45);
  const result = wedge.slice();
  for (const word of (await solve(wedge, slope, slope, kind, air))!) result[word & 0x3fffff] = word >>> 22;
  expect(result.subarray(13 * 48)).toContain(liquid);
  for (const id of [liquid, powder, wall])
    expect(result.filter(c => c === id)).toHaveLength(wedge.filter(c => c === id).length);
});

it('breaks up long steps on a falling powder column without losing grains', async () => {
  const bytes = await readFile(new URL('../src/liquids/simulation/kernel.wasm', import.meta.url));
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const box = { ...bounds, height: 40 };
  const cells = new Uint16Array(box.width * box.height).fill(air);
  cells.fill(wall, at(0, 36));
  for (let y = 4; y < 36; y++) cells.fill(powder, at(24, y), at(40, y));
  const edits = (await solve(cells, box, box, kind, air))!;
  for (const word of edits) cells[word & 0x3fffff] = word >>> 22;
  const heights = new Uint8Array(box.width);
  cells.forEach((id, i) => { if (id === powder) heights[i % box.width]++; });
  expect(heights.reduce((a, b) => a + b, 0)).toBe(16 * 32);
  let run = 0, longest = 0;
  for (let x = 1; x < box.width; x++) {
    run = Math.abs(heights[x] - heights[x - 1]) >= 2 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  // The old solver produced 13 consecutive steep steps on each side.
  expect(longest).toBeLessThan(8);
  expect(await solve(cells, box, box, kind, air)).toHaveLength(0);
});

it('fills submerged air pockets from the free surface beside a buried grain without preview lighting', async () => {
  const bytes = await readFile(new URL('../src/liquids/simulation/kernel.wasm', import.meta.url));
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const [empty, rock, grain, water] = [1, 2, 3, 4].map(k => movement.indexOf(k));
  const cells = new Uint16Array(bounds.width * bounds.height).fill(rock);
  for (let y = 2; y < 24; y++) cells.fill(y < 6 ? empty : water, at(4, y), at(28, y));
  cells[at(4, 22)] = grain;
  for (let y = 12; y < 16; y++) cells.fill(empty, at(12, y), at(18, y));
  const result = cells.slice();
  const frame = await settle(cells, bounds, () => false, false);
  for (const word of frame!.edits) result[word & 0x3fffff] = word >>> 22;
  expect(result.filter(v => v === water).length).toBe(cells.filter(v => v === water).length);
  expect(result[at(4, 22)]).toBe(grain);
  expect(result.slice(at(4, 6), at(28, 6)).every(v => v === empty)).toBe(true);
  for (let y = 12; y < 16; y++) expect(result.slice(at(12, y), at(18, y)).every(v => v === water)).toBe(true);

  // An unmeasured shore and floor freeze the first pocket, leaving the
  // separate sealed one free to draw a continuous run from the surface.
  cells[at(3, 5)] = cells[at(15, 16)] = 0;
  cells.fill(empty, at(20, 16), at(25, 16));
  const guarded = await settle(cells, bounds, () => false, false);
  expect(guarded!.edits).toHaveLength(10);
  const next = cells.slice();
  for (const word of guarded!.edits) next[word & 0x3fffff] = word >>> 22;
  expect(next.slice(at(5, 6), at(10, 6)).every(v => v === empty)).toBe(true);
  expect(next.slice(at(20, 16), at(25, 16)).every(v => v === water)).toBe(true);
});

it('levels a pool into a rock recess while keeping its unmeasured bed intact', async () => {
  const bytes = await readFile(new URL('../src/liquids/simulation/kernel.wasm', import.meta.url));
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const cells = new Uint16Array(bounds.width * bounds.height).fill(wall);
  for (let y = 2; y < 20; y++) cells.fill(y < 6 ? air : liquid, at(4, y), at(23, y));
  cells[at(7, 20)] = 0;
  cells[at(23, 13)] = air;
  cells[at(23, 14)] = liquid;
  const next = cells.slice();
  for (const word of (await solve(cells, bounds, bounds, kind, air))!) next[word & 0x3fffff] = word >>> 22;
  expect(next[at(23, 13)]).toBe(liquid);
  expect(next[at(7, 19)]).toBe(liquid);
  expect(next[at(7, 20)]).toBe(0);
  expect(next.filter(c => c === liquid)).toHaveLength(cells.filter(c => c === liquid).length);
});

it('lets water slide past a trapped grain only if both diagonal exits are supported', async () => {
  const bytes = await readFile(new URL('../src/liquids/simulation/kernel.wasm', import.meta.url));
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const cells = new Uint16Array(bounds.width * bounds.height).fill(air);
  cells.fill(wall, at(4, 25), at(20, 25));
  cells[at(12, 24)] = powder;
  for (let y = 21; y < 24; y++) cells[at(12, y)] = liquid;
  const run = () => solve(cells, bounds, bounds, kind, air);
  const changes = (await run())!;
  expect(changes.length).toBeGreaterThan(0);
  expect(changes.some(word => (word & 0x3fffff) === at(12, 24))).toBe(false);
  cells[at(11, 25)] = air;
  expect(await run()).toHaveLength(0);
  cells[at(11, 25)] = 0;
  expect(await run()).toHaveLength(0);
});

it('drains a shelf into a static room and preserves the landing mask through lighting', async () => {
  const bytes = await readFile(new URL('../src/liquids/simulation/kernel.wasm', import.meta.url));
  vi.stubGlobal('fetch', async () => new Response(new Uint8Array(bytes)));
  const empty = movement.indexOf(1), rock = movement.indexOf(2);
  const water = MATERIAL_NAMES_BY_ID.indexOf('water') + 1;
  const oil = MATERIAL_NAMES_BY_ID.indexOf('oil') + 1;
  const cells = new Uint16Array(bounds.width * bounds.height).fill(rock);
  for (let y = 3; y < 12; y++) cells.fill(empty, at(6, y), at(40, y));
  for (let y = 7; y < 12; y++) cells.fill(water, at(6, y), at(14, y));
  for (let y = 12; y < 27; y++) cells.fill(STATIC_AIR, at(20, y), at(40, y));
  // A separate oil/water column cannot exchange across the solid divider.
  cells[at(48, 14)] = water;
  cells[at(48, 15)] = oil;
  const frame = (await settle(cells.slice(), bounds, () => false, true))!;
  const unlit = (await settle(cells.slice(), bounds, () => false, false))!;
  expect(frame.pages).toEqual(unlit.pages);
  const next = cells.slice();
  for (const word of frame.edits) next[word & 0x3fffff] = word >>> 22;
  expect(next.filter(v => v === water)).toHaveLength(41);
  expect([next[at(48, 14)], next[at(48, 15)]]).toEqual([oil, water]);
  expect(next.slice(at(6, 7), at(40, 12)).includes(water)).toBe(false);
  expect(next.slice(at(20, 25), at(40, 25)).every(v => v === water)).toBe(true);
  expect(frame.pages.slice(6 * 2048).filter(v => v === (STATIC_WET_FLAG | water))).toHaveLength(40);
  // The shelf is outside the displayed patch. Its water still lands inside.
  const crop = { x: bounds.x + 16, y: bounds.y + 16, width: 32, height: 16 };
  for (const lighting of [true, false]) {
    const clipped = (await settle(cells.slice(), bounds, () => false, lighting, crop))!;
    expect(clipped.edits).toHaveLength(40);
    expect(Array.from(clipped.edits, word => word & 0x3fffff).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 40 }, (_, i) => (9 + Math.floor(i / 20)) * 32 + 4 + i % 20));
    expect(clipped.pages.slice(6 * 2048).filter(v => v === (STATIC_WET_FLAG | water))).toHaveLength(40);
  }
  expect((await settle(next, bounds, () => false, false))?.pages).toHaveLength(0);
  expect(await settle(next, bounds, () => true, false)).toBeUndefined();
});

it('keeps RGB separate from the material ID on both moving and still pages', () => {
  const edits = Uint32Array.of((liquid << 22) | at(15, 15));
  const light = Uint32Array.of(at(15, 15), 0x125634, at(16, 0), 0x001102);
  const pages = previewPages(bounds, edits, light)!;
  expect(Array.from(pages.slice(0, 2))).toEqual([0x8001, 0x8004]);
  const first = 6 * 2048 + 255, next = 6 * 2048 + 3 * 256;
  const cell = (i: number) => [pages[i], pages[i + 256], pages[i + 512]];
  expect(cell(first)).toEqual([liquid, 0x1256, 0x34]);
  expect(cell(next)).toEqual([0, 0x11, 2]);
});

it('rejects invalid pages instead of displaying a partial material grid', () => {
  const first = (511 << 22) | at(15, 15);
  expect(previewPages(bounds, Uint32Array.of(first, 1 << 22 | 2048))).toBeUndefined();
  expect(previewPages(bounds, Uint32Array.of(first, 0))).toBeUndefined();
  const full = { ...bounds, width: 1024, height: 1024 };
  const edits = Uint32Array.from({ length: 2049 }, (_, i) => (1 << 22) | (i >> 6) * 16384 | (i & 63) * 16);
  expect(previewPages(full, edits)).toBeUndefined();
});
