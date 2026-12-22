import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import JSZip from 'jszip';
import { decode } from 'fast-png';
import { decodePngToRgba } from '../src/telescope/png-decode';
import source from '../src/data/atlas.json';
import { type AtlasEntry, projectMarkerGroup, touchesMarker } from '../src/telescope/marker-projection';
import { MarkerStream } from '../src/telescope/marker-member';
import { restoreMarkers } from '../src/telescope/marker-records';
import { drawMarkerLayers, markerLayerCapacity } from '../src/telescope/marker-layers';
import { footholdMask } from '../src/telescope/lukki-scenes';
import { encodeScenePixelRuns } from '../src/telescope/scene-pixel-runs';
import type { StaticTerrainMask } from '../src/telescope/static-terrain-mask';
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
  items: [{ type: 'entity', x: x + pw * Math.floor(size * 512 / 10) * 10, y, entity: key.slice(6), id: 'unchanged' }] });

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
            const u = left - pw * Math.floor(size * 512 / 10) * 10;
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

it('distinguishes solids, empty cells, spawn triggers, water and forced air in both source formats', () => {
  const bytes = Uint8Array.from([0xffffff, 0x708040, 0x3abb30, 0xc88d1a, 0x2f554c, 66, 0, 0xffffff]
    .flatMap((color, i) => [color >> 16, color >> 8, color, i === 7 ? 0 : 255]));
  const mask = footholdMask({ bytes, encoding: 'rgba', width: 8, height: 1, clamped: false });
  expect([...mask.bits]).toEqual([7]);
  expect([...mask.airBits!]).toEqual([48]);
  const long = new Uint8Array(72 * 4);
  long.fill(255, 4, 65 * 4);
  const encoded = encodeScenePixelRuns(long, 72, 1);
  expect(encoded.encoding).toBe('runs');
  expect([...footholdMask(encoded).bits]).toEqual([254,255,255,255,255,255,255,255,1]);
});

const sheet = decode(readFileSync('public/assets/spritesheet.png'));
function inspectLegs(keys: string[], x: number, y: number, mask: StaticTerrainMask) {
  const body = atlas[keys.at(-1)!];
  let painted = 0, overlap = 0, commands = 0;
  drawMarkerLayers(atlas, keys, false, false, 1, 1, x, y, 0, 0, 0, 0, 1, 0,
    (sx, sy, w, h, left, top) => {
      commands++;
      if (sx === body.x && sy === body.y) return;
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        if (!sheet.data[((sy + j) * sheet.width + sx + i) * 4 + 3]) continue;
        painted++;
        const u = left + i - mask.x, v = top + j - mask.y;
        if (u < 0 || v < 0 || u >= mask.width || v >= mask.height) continue;
        const p = u + v * mask.width;
        if (mask.bits[p >> 3] & (1 << (p & 7))) overlap++;
      }
    });
  expect(commands).toBeLessThanOrEqual(markerLayerCapacity(keys));
  expect(painted).toBeGreaterThan(0);
  return overlap;
}

it('stops legs at the actual pit walls, including a spider across the divider outside the stamp', async () => {
  const zip = await JSZip.loadAsync(readFileSync('public/data.zip'));
  for (const [name, left, top, species, points] of [
    ['pit03', 235, 7207, 'lukki_longleg', [[333, 7398]]], // Regular 4913152
    ['pit02', -3925, 8297, 'lukki_dark', [[-3847, 8639], [-3781, 8642], [-3704, 8628]]], // Regular 34913152
  ] as const) {
    const image = decodePngToRgba(await zip.file('data/biome_impl/rainforest/' + name + '.png')!.async('arraybuffer'));
    const mask = { x: left, y: top, ...footholdMask(encodeScenePixelRuns(image.data, image.width, image.height)) };
    const check = (x: number, y: number) => {
      const p = (y - top) * mask.width + x - left;
      return !!(mask.bits[p >> 3] & (1 << (p & 7)));
    };
    // Native RaytraceSurfaces observations on the two supplied seeds.
    if (name === 'pit03') expect([279, 280, 357, 358].map(x => check(x, 7398))).toEqual([true, false, false, true]);
    else expect([-3873, -3872, -3752, -3751].map(x => check(x, 8639))).toEqual([true, false, false, true]);
    for (const [px, py] of points) {
      const minX = Math.floor((px + 17920) / 512) - 1, minY = Math.floor((py + 7168) / 512) - 1;
      const validChunks = new Set<string>();
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) validChunks.add([minX + i, minY + j].join(','));
      const config = { worldSize: 70, worldCenter: 35, scenes: [mask],
        layers: [{ width: 156, minX, minY, validChunks, buffer: new Uint8Array(156 * 160 * 3) }] };
      const roots = [{ type: 'enemies', x: px, y: py, items: [{ type: 'entity', x: px, y: py, entity: species }] }];
      const markers = await projectMarkerGroup(roots, 0, 35, atlas, false);
      const fallback = structuredClone(markers);
      placeLukki(config, atlas, markers, kernel);
      placeLukki(config, atlas, fallback);
      expect(fallback).toStrictEqual(markers);
      expect(inspectLegs(markers[0].spriteKey as string[], px, py, mask)).toBe(0);
    }
  }
});

it('preserves clipped legs in a later shelf, through worker transfer and a bake round trip', async () => {
  const roots = [spawn('enemy:lukki_longleg')];
  const strip = { x: x - 32, y: y - 2, width: 64, height: 4, bits: new Uint8Array(32).fill(255) };
  const input = { ...field(() => false), scenes: [strip] };
  const markers = await projectMarkerGroup(roots, 0, 35, atlas, false);
  const restored = structuredClone(markers);
  placeLukki(input, atlas, markers, kernel);
  const saved = saveLukkiPoses(markers, 70);
  placeLukki({ worldSize: 70, worldCenter: 35, layers: [], saved }, atlas, restored);
  expect(restored).toStrictEqual(structuredClone(markers));
  expect(inspectLegs(restored[0].spriteKey as string[], x, y, strip)).toBe(0);
  const cleared = { ...strip, bits: new Uint8Array(32), airBits: strip.bits };
  const fresh = await projectMarkerGroup(roots, 0, 35, atlas, false);
  placeLukki({ ...input, scenes: [strip, cleared] }, atlas, fresh, kernel);
  expect(inspectLegs(fresh[0].spriteKey as string[], x, y, strip)).toBeGreaterThan(0);
});

it('uses the adjacent jungle at a chunk seam and preserves species-specific clearing sizes', async () => {
  expect(species.map(key => [key, atlas[key].lukki![3]])).toEqual([
    ['enemy:lukki', 13], ['enemy:lukki_creepy', 0], ['enemy:lukki_creepy_long', 0],
    ['enemy:lukki_dark', 19], ['enemy:lukki_longleg', 0], ['enemy:lukki_tiny', 5],
  ]);
  const marker = await projectMarkerGroup([spawn('enemy:lukki_dark')], 0, 32, atlas, false);
  marker[0].osdX = 513;
  const other = structuredClone(marker);
  const input = field(() => false, 64);
  placeLukki(input, atlas, marker, kernel);
  placeLukki(input, atlas, other);
  expect(other).toStrictEqual(marker);
  expect(marker[0].spriteKey).toHaveLength(10);
});
