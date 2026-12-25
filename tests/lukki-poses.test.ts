import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import JSZip from 'jszip';
import { decode } from 'fast-png';
import { decodePngToRgba } from '../src/telescope/png-decode';
import source from '../src/data/atlas.json';
import { type AtlasEntry, type MarkerLayers, projectMarkerGroup, touchesMarker } from '../src/telescope/marker-projection';
import { MarkerStream } from '../src/telescope/marker-member';
import { restoreMarkers } from '../src/telescope/marker-records';
import { drawMarkerLayers, markerLayerCapacity } from '../src/telescope/marker-layers';
import { footholdMask } from '../src/telescope/lukki-scenes';
import { encodeScenePixelRuns } from '../src/telescope/scene-pixel-runs';
import type { StaticTerrainMask } from '../src/telescope/static-terrain-mask';
import { placeLukki } from '../src/telescope/lukki-poses';
import { lukkiInput, type LukkiInput } from '../src/telescope/lukki-input';
import { readLukkiPoses, restoreWallPoses, saveLukkiPoses } from '../src/telescope/lukki-records';
import { contactTable, directions, extensions, legShape, limbJoint } from '../src/telescope/lukki-shape.js';
import { poses, reaches, rays, tips } from '../src/data/lukki-contacts.json';
import { generateBiomeData } from '../lib/noita-telescope-vm/js/biome_generator.js';
import { generateBiomeTiles } from '../lib/noita-telescope-vm/js/tile_generator.js';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { createMaterialField } from '../lib/noita-telescope-vm/js/engine_resolve/material_field.js';
import { ids as liquids } from '../src/telescope/scene-liquid-palette.json';
import archived from '../src/telescope/legacy-lukki-poses.json';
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
    // Use a material stamp for an exact, straight wall. The game warps
    // procedural Wang samples by several pixels even for a flat input.
    const boundary = (pixel: number, offset: number) => Math.floor((pixel + offset) / 10) * 10 + 5 - offset;
    for (const solid of [(u: number) => u >= boundary(x + 30, size * 256),
      (u: number) => u <= boundary(x - 30, size * 256),
      (_: number, v: number) => v >= boundary(y + 30, 7168),
      (_: number, v: number) => v <= boundary(y - 30, 7168)]) {
      const input = field(() => false, size);
      const bits = new Uint8Array(320 * 320 / 8);
      for (let j = 0; j < 320; j++) for (let i = 0; i < 320; i++) {
        if (solid(x - 160 + i + .5, y - 160 + j + .5)) bits[j * 40 + (i >> 3)] |= 1 << (i & 7);
      }
      const wall = { x: x - 160 + pw * Math.floor(size * 512 / 10) * 10, y: y - 160, width: 320, height: 320, bits };
      input.scenes = [wall];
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
        expect(inspectLegs(keys, marker.osdX, marker.osdY, wall)).toBe(0);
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

it('preserves signed offsets and clipping alongside older baked poses', () => {
  const keys = () => ['enemy:lukki', ...Array.from({ length: 8 }, (_, i) => 'enemy:lukki/' + i), 'enemy:lukki/body'] as MarkerLayers;
  const items = [0, 1, 2, 3].map(i => {
    const spriteKey = keys();
    if (i & 1) spriteKey.visibleRects = new Uint8Array([1, 0, 0, 3, 2, 9, 0, 0, 2, 2]);
    if (i & 2) spriteKey.legOffsets = Int8Array.from({ length: 16 }, (_, j) => j - 8);
    return { pw: 0, osdX: x + i, osdY: y, spriteKey };
  });
  const saved = saveLukkiPoses(items, 70);
  const read = readLukkiPoses(saved, 70);
  for (const { spriteKey, osdX } of items) {
    const pose = read({ key: spriteKey[0], x: osdX, y, count: 8 })!;
    expect([...pose.slice(0, 8)]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(new Int8Array(pose.buffer, pose.byteOffset + 8, 16)).toEqual(spriteKey.legOffsets ?? new Int8Array(16));
    expect(pose.slice(24)).toEqual(spriteKey.visibleRects ?? new Uint8Array());
  }
  const truncated = readLukkiPoses({ 0: btoa(atob(saved[0]).slice(0, -1)) }, 70);
  expect(truncated({ key: 'enemy:lukki', x: x + 3, y, count: 8 })).toBeUndefined();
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

it('keeps every tip on the sprite sheet and every allowed leg offset attached to the body', () => {
  const ink = (a: AtlasEntry, u: number, v: number) => u >= 0 && v >= 0 && u < a.w && v < a.h &&
    !!sheet.data[((a.y + v) * sheet.width + a.x + u) * 4 + 3];
  for (const key of species) {
    const body = atlas[key + '/body'], ends = tips[key as keyof typeof tips];
    const folded = directions * extensions.length * 8;
    expect(ends).toHaveLength(folded + directions * 2);
    for (let code = 0; code < directions * extensions.length; code++) {
      const leg = atlas[key + '/' + code], k = code * 8;
      expect(ink(leg, leg.ox! + ends[k], leg.oy! + ends[k + 1])).toBe(true);
      let best = Infinity, x = 0, y = 0;
      for (let j = 0; j < leg.h; j++) for (let i = 0; i < leg.w; i++) {
        if (!ink(leg, i, j)) continue;
        const u = i - leg.ox!, v = j - leg.oy!, d = (u + .5) ** 2 + (v + .5) ** 2;
        if (d < best) { x = u; y = v; best = d; }
      }
      const axes = [rays[Math.floor(code / extensions.length)], [256, 0], [0, 256]];
      if (code % extensions.length === 0) {
        const at = folded + code / extensions.length * 2;
        expect(ink(body, body.ox! + x + ends[at], body.oy! + y + ends[at + 1])).toBe(true);
      }
      for (const [a, [u, v]] of axes.entries()) {
        for (let n = ends[k + 2 + a * 2]; n <= ends[k + 3 + a * 2]; n++) {
          const dx = (n * u + 128) >> 8, dy = (n * v + 128) >> 8;
          if (!ink(body, body.ox! + x + dx, body.oy! + y + dy)) throw Error(key + '/' + code + ' detached');
          if (Math.hypot(ends[k] + dx, ends[k + 1] + dy) > atlas[key].lukki![0]) throw Error(key + '/' + code + ' overstretched');
        }
      }
    }
  }
});

async function lair(seed: number) {
  const png = (path: string) => decodePngToRgba(Uint8Array.from(readFileSync('lib/noita-telescope-vm/data/' + path + '.png')).buffer);
  const base = png('biome_maps/biome_map');
  const biomeData = generateBiomeData(seed, 0, 'normal', Uint32Array.from(base.data), base.width, base.height) as { pixels: Uint32Array };
  const config = { rainforest_dark: { ...GENERATOR_CONFIG.rainforest_dark, enabled: true, wangData: png('wang_tiles/rainforest_dark') } };
  vi.stubGlobal('document', { createElement: () => createCanvas(1, 1) });
  const tileLayers = await generateBiomeTiles(biomeData.pixels, base.width, base.height, config, seed, 0, 0, 'normal')
    .finally(() => vi.unstubAllGlobals());
  const input = lukkiInput({ tileLayers, biomeData, worldSize: 70, worldCenter: 35 } as unknown as GenerationResult, false)!;
  return { input, tileLayers, biomeData };
}

it('braces the Daily lair spiders against the arch, left wall and right wall at the painted tips', async () => {
  const seed = 491315506;
  const { input, tileLayers, biomeData } = await lair(seed);
  const { materialAt } = createMaterialField(tileLayers, biomeData, GENERATOR_CONFIG, 70, seed);
  const solid = (x: number, y: number) => {
    const id = materialAt(x, y);
    return id > 0 && !liquids.includes(id);
  };
  // Native spawn positions from the west arch and the eastern room.
  const points = [['lukki_creepy_long', -4818, 7994], ['lukki', -4869, 8013], ['lukki_dark', -4400, 7974]] as const;
  const roots = points.map(([entity, x, y]) => ({ type: 'enemies', x, y, items: [{ type: 'entity', entity, x, y }] }));
  const wasm = await projectMarkerGroup(roots, 0, 35, atlas, false), js = structuredClone(wasm), daily = structuredClone(wasm);
  placeLukki(input, atlas, wasm, kernel);
  placeLukki(input, atlas, js);
  expect(wasm).toStrictEqual(js);
  const saved = archived['regular-491315506-full-pixel-v21-instant-gold-cavern-a6b55f3862780aca-cpu'];
  placeLukki({ ...input, layers: [], saved }, atlas, daily);
  for (const data of [wasm, daily]) {
    const contacts = data.map(marker => {
      const keys = marker.spriteKey as MarkerLayers;
      const ends = tips[keys[0] as keyof typeof tips];
      expect(keys.legOffsets).toBeDefined();
      const hits: number[][] = [];
      for (let i = 1; i < keys.length - 1; i++) {
        const k = Number(keys[i].split('/')[1]) * 8;
        const dx = ends[k] + keys.legOffsets![2 * i - 2], dy = ends[k + 1] + keys.legOffsets![2 * i - 1];
        const x = marker.osdX + dx, y = marker.osdY + dy;
        expect(touchesMarker(marker, atlas, x, y)).toBe(true);
        if (solid(x, y)) continue;
        if ([-1, 0, 1].some(u => [-1, 0, 1].some(v => solid(x + u, y + v)))) hits.push([dx, dy]);
      }
      return hits;
    });
    const [arch, green, dark] = contacts;
    expect(arch.filter(([, dy]) => dy < -60).length).toBeGreaterThanOrEqual(2);
    expect(arch.filter(([, dy]) => dy > 0).length).toBeGreaterThanOrEqual(3);
    expect(green.some(([dx]) => dx < -30)).toBe(true);
    expect(dark.some(([dx, dy]) => dx > 20 && dy < 0)).toBe(true);
    expect(dark.filter(([, dy]) => dy <= -20).length).toBeGreaterThanOrEqual(2);
  }
});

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

it('keeps the Daily Hämähäkki below the captured ceiling at Y 7168 in the live and saved views', async () => {
  const { input } = await lair(1783089203);
  const id = 'd-d-pw_0_0_enemies_-2685_7177_2197_item_entity_-2680_7182_0';
  const roots = [{ type: 'enemies', biome: 'rainforest_dark', x: -2685, y: 7177,
    items: [{ type: 'entity', entity: 'lukki', x: -2679.977569103241, y: 7182.022430896759, id }] }];
  const mask = { x: -3072, y: 6656, width: 512, height: 512, bits: new Uint8Array(32768).fill(255) };
  expect(input.walls![27 * 70 + 29]).toBe(1);
  const markers = await projectMarkerGroup(roots, 0, 35, atlas, false);
  const fallback = structuredClone(markers), baked = structuredClone(markers), prior = structuredClone(markers);
  placeLukki(input, atlas, markers, kernel);
  placeLukki(input, atlas, fallback);
  expect(fallback).toStrictEqual(markers);
  expect(markers[0]).toMatchObject({ osdX: -2680, osdY: 7182, poi: { id } });
  const render = 'regular-1783089203-full-pixel-v21-instant-gold-cavern-74edfb62a71064da-cpu';
  const old = 'iPUOHEBJQIUjHF0VffoB+gMD+gABAgT+/wAFAfk=';
  const updated = restoreWallPoses(old, render, 0);
  expect(restoreWallPoses(old, render + '-other', 0)).toBe(old);
  expect(restoreWallPoses(updated, render, 0)).toBe(updated);
  placeLukki({ ...input, layers: [], saved: { 0: old } }, atlas, prior);
  placeLukki({ ...input, layers: [], saved: { 0: updated } }, atlas, baked);
  expect(baked).toStrictEqual(markers);
  expect(inspectLegs(prior[0].spriteKey as string[], -2680, 7182, mask)).toBeGreaterThan(0);
  expect(inspectLegs(markers[0].spriteKey as string[], -2680, 7182, mask)).toBe(0);
  const keys = markers[0].spriteKey as MarkerLayers;
  const ends = tips['enemy:lukki'];
  const feet = keys.slice(1, -1).map((key, i) =>
    7182 + ends[Number(key.split('/')[1]) * 8 + 1] + (keys.legOffsets?.[i * 2 + 1] ?? 0));
  expect(feet).toContain(7168);
});

it('checks every side of solid rock in physical chunks across parallel worlds', async () => {
  for (const size of [64, 70]) for (const pw of [-1, 0, 1]) {
    for (const [cx, cy] of [[0,-1],[0,1],[-1,0],[1,0]]) {
      const input = field(() => false, size);
      input.walls = new Uint8Array(48 * size);
      input.walls[(14 + cy) * size + size / 2 + cx] = 1;
      const left = pw * size * 512;
      const mask = { x: left + cx * 512, y: cy * 512, width: 512, height: 512, bits: new Uint8Array(32768).fill(255) };
      const px = left + 256 + 244 * cx, py = 256 + 244 * cy;
      const roots = species.map(name => ({ type: 'enemies', x: px, y: py,
        items: [{ type: 'entity', entity: name.slice(6), x: px - .32, y: py + .26 }] }));
      const markers = await projectMarkerGroup(roots, pw, size / 2, atlas, false);
      const js = structuredClone(markers);
      placeLukki(input, atlas, markers, kernel);
      placeLukki(input, atlas, js);
      expect(js).toStrictEqual(markers);
      for (const item of markers) {
        expect([item.osdX, item.osdY]).toEqual([px, py]);
        expect(inspectLegs(item.spriteKey as string[], px, py, mask)).toBe(0);
      }
    }
  }
});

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
