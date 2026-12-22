import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import source from '../src/data/atlas.json';
import { type AtlasEntry, projectMarkerGroup, touchesMarker } from '../src/telescope/marker-projection';
import { MarkerStream } from '../src/telescope/marker-member';
import { restoreMarkers } from '../src/telescope/marker-records';
import { drawMarkerLayers } from '../src/telescope/marker-layers';
import { lukkiInput, placeLukki, type LukkiInput } from '../src/telescope/lukki-poses';
import { readLukkiPoses, saveLukkiPoses } from '../src/telescope/lukki-records';
import { contactTable, directions, extensions, legShape, limbJoint } from '../src/telescope/lukki-shape.js';
import { poses, reaches } from '../src/data/lukki-contacts.json';
import type { WorldKernel } from '../src/telescope/world-kernel';
import type { GenerationResult } from '../src/telescope/telescope-adapter';

const atlas: Record<string, AtlasEntry> = source;
const kernel = new WebAssembly.Instance(new WebAssembly.Module(readFileSync('src/telescope/worldgen.wasm'))).exports as WorldKernel;
const species = Object.keys(atlas).filter(key => atlas[key].lukki);
const x = 240, y = 240;
const spawn = (key: string, pw = 0, size = 70) => ({ type: 'enemies', biome: 'rainforest', x, y,
  items: [{ type: 'entity', x: x + pw * size * 512, y, entity: key.slice(6), id: 'unchanged' }] });

function field(solid: (x: number, y: number) => boolean, size = 70): LukkiInput {
  const buffer = new Uint8Array(52 * 56 * 3);
  const minX = size / 2, minY = 14;
  for (let j = 0; j < 52; j++) for (let i = 0; i < 52; i++) {
    const index = ((j + 4) * 52 + i) * 3;
    if (solid(i * 10 - (minX * 512) % 10, j * 10 - (minY * 512) % 10))
      buffer.set([0x70, 0x80, 0x40], index); // Explicit soil_dead, no procedural density bands.
  }
  return { worldSize: size, worldCenter: minX, layers: [{ width: 52, minX, minY, buffer,
    validChunks: new Set([minX + ',' + minY]) }] };
}

it('agrees with captured IKLimbComponent joints, including side interpolation and thigh extension', () => {
  // Native Daily 491315506. Each point is relative to the limb child,
  // whose transform follows the parent by one physics step.
  for (const [length, side, x, y, kx, ky] of [
    [120, .98742, -3250.24438 + 3229.00024, 7728.91748 - 7727.53271, -3243.49023 + 3229.00024, 7699.63477 - 7727.53271],
    [80, .99977, -3066.32251 + 3064.05518, 7505.63916 - 7562.5415, -3051.23926 + 3064.05518, 7531.5332 - 7562.5415],
  ]) {
    const [u, v] = limbJoint(length, x, y, side);
    expect(Math.hypot(u - kx, v - ky)).toBeLessThan(.002);
  }
  expect(limbJoint(40, 0, 0)).toEqual([2, 0]);
});

it('has complete native leg counts and every prebaked angle within the indexed extent', () => {
  expect(species).toHaveLength(6);
  expect(reaches).toEqual([14, 40, 80, 120]);
  expect(poses).toEqual(contactTable(reaches));
  for (const key of species) {
    const { w, h, ox, oy, lukki } = atlas[key];
    expect(lukki![1]).toBe(key.endsWith('tiny') ? 6 : 8);
    for (let slot = 0; slot < directions; slot++) for (const [tier, reach] of extensions.entries()) {
      const part = atlas[key + '/' + (slot * extensions.length + tier)];
      const [kx, ky, fx, fy] = legShape(slot, reach, lukki![0]);
      expect(Math.max(Math.hypot(kx, ky), Math.hypot(fx - kx, fy - ky))).toBeLessThanOrEqual(lukki![0] / 2 + 2);
      expect(part.multipart).toBeTruthy();
      expect(ox! - part.ox!).toBeGreaterThanOrEqual(0);
      expect(oy! - part.oy!).toBeGreaterThanOrEqual(0);
      expect(ox! - part.ox! + part.w).toBeLessThanOrEqual(w);
      expect(oy! - part.oy! + part.h).toBeLessThanOrEqual(h);
    }
  }
});

it('chooses the same poses in Wasm and the fallback against floors, walls and ceilings in every world', async () => {
  for (const pw of [-1, 0, 1]) for (const size of [64, 70]) {
    const roots = species.map(key => spawn(key, pw, size));
    const baseline = await projectMarkerGroup(roots, pw, size / 2, atlas, false);
    const variants = new Set<string>();
    // A flat wall is halfway between the last air and first solid Wang
    // sample. Their phase changes with the world's offset from the grid.
    const boundary = (pixel: number, offset: number) => Math.floor((pixel + offset) / 10) * 10 + 5 - offset;
    for (const solid of [(u: number) => u >= boundary(x + 30, size * 256),
      (u: number) => u <= boundary(x - 30, size * 256),
      (_: number, v: number) => v >= boundary(y + 30, 7168),
      (_: number, v: number) => v <= boundary(y - 30, 7168)]) {
      const input = field(solid, size);
      const local = structuredClone(baseline), wasm = structuredClone(baseline);
      expect(placeLukki(input, atlas, wasm, kernel)).toBe(6);
      placeLukki(input, atlas, local);
      expect(wasm).toStrictEqual(local);
      variants.add(JSON.stringify(wasm.map(m => m.spriteKey)));
      for (const [i, marker] of wasm.entries()) {
        const keys = marker.spriteKey as string[];
        expect(keys[0]).toBe(species[i]);
        expect(new Set(keys).size).toBe(atlas[keys[0]].lukki![1] + 2);
        expect(keys.at(-1)).toBe(keys[0] + '/body');
        expect(marker.poi).toEqual(baseline[i].poi);
        const drawn: number[] = [];
        drawMarkerLayers(atlas, keys, false, false, marker.w, marker.h, marker.osdX, marker.osdY, 0, 0, 0, 0, 1, 0,
          (_sx, _sy, w, h, left, top) => {
            drawn.push(w);
            const u = left - pw * size * 512;
            expect(solid(u + .5, top + .5) || solid(u + w - .5, top + h - .5),
              JSON.stringify([keys[drawn.length], size, pw, u, top, u + w - 1, top + h - 1])).toBe(false);
          });
        expect(drawn).toHaveLength(keys.length - 1);
        expect(touchesMarker(marker, atlas, marker.osdX, marker.osdY)).toBe(true);
        expect(touchesMarker(marker, atlas, marker.osdX + marker.w / 2, marker.osdY + marker.h / 2)).toBe(false);
      }
    }
    expect(variants.size).toBe(4);
  }
});

it('braces on both sides of the body instead of sending the legs into open air above a floor', async () => {
  const roots = ['enemy:lukki', 'enemy:lukki_longleg', 'enemy:lukki_dark'].map(key => spawn(key));
  const markers = await projectMarkerGroup(roots, 0, 35, atlas, false);
  const floor = field((_, v) => v >= 257);
  placeLukki(floor, atlas, markers, kernel);
  for (const marker of markers) {
    const keys = marker.spriteKey as string[];
    const length = atlas[keys[0]].lukki![0];
    const supports = keys.slice(1, -1).map(key => {
      const code = Number(key.split('/')[1]);
      return legShape(Math.floor(code / extensions.length), extensions[code % extensions.length], length);
    }).filter(([, , , v]) => Math.round(v) >= 13 && Math.round(v) <= 17);
    expect(supports.length).toBeGreaterThanOrEqual(4);
    expect(supports.some(([, , u]) => u < 0)).toBe(true);
    expect(supports.some(([, , u]) => u > 0)).toBe(true);
  }
});

it('keeps stable POI IDs and reuses already placed sprites for reload and baked clicks', async () => {
  const roots = [spawn('enemy:lukki_longleg'), spawn('enemy:sheep')];
  const groups: [string, number][] = [['0,0', roots.length]];
  const stream = new MarkerStream(atlas, groups, false);
  await stream.project(roots, '0,0', 0, 35, 0, 0);
  const packed = stream.records.finish(groups, stream.index());
  expect(stream.lukkiRows).toEqual([0]);
  const coords = packed.coordinates.slice(), refs = packed.references.slice();
  const input = field((_, v) => v >= y + 30);
  placeLukki(input, atlas, packed, kernel, stream.lukkiRows);
  expect(packed.coordinates).toEqual(coords);
  expect(packed.references[4]).not.toBe(refs[4]);
  refs[4] = packed.references[4];
  expect(packed.references).toEqual(refs);
  const restored = await restoreMarkers(structuredClone(packed), [['0,0', roots]], () => undefined);
  const saved = saveLukkiPoses(restored.items, 70);
  const baked = await projectMarkerGroup(roots, 0, 35, atlas, false);
  placeLukki({ ...input, layers: [], saved }, atlas, baked);
  expect(baked).toStrictEqual(restored.items);
  expect(baked[0].poi.id).toBe('unchanged');
  expect(readLukkiPoses(saved, 70)({ x: x + 1, y, key: 'enemy:lukki_longleg', count: 8 })).toBeUndefined();
  expect(readLukkiPoses({ 0: '!' }, 70)({ x, y, key: 'enemy:lukki_longleg', count: 8 })).toBeUndefined();
  expect(lukkiInput({} as GenerationResult, true)).toBeUndefined();
  expect(lukkiInput({} as GenerationResult, false)).toBeUndefined();
});
