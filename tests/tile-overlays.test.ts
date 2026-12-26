import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { generationInputResolver } from '../build_scripts/vite-generation-inputs';
import { packBiomePalette } from '../build_scripts/vite-telescope-inputs';
import { createBiomeLookup } from '../src/worldgen/biome-lookup';
import { createFillColors, createFillPainter, chunkAtRasterTile, edgeNoiseOverlayExceptions, transparentBackgroundExceptions }
  from '../src/worldgen/fill-overlays';
import { tileToWorldCoordinates, getWorldSize } from '../src/worldgen/generation-utils';
import { biomePalettes, channelDistance, makeBlackTransparent } from '../src/worldgen/tile-colors';
import { createTilePainter, type Layer } from '../src/worldgen/tile-overlays';

const root = resolve(import.meta.dirname, '..');
const dirs = ['noita-telescope', 'noita-telescope-vm'].map(fork => resolve(root, 'lib', fork, 'js'));
const names = { 1: 'room', 2: 'lake', 3: 'mine', 4: 'roomOnly', 5: 'mountain_tree', 6: 'ore' };
const config = Object.fromEntries(Object.entries(names).map(([color, name]) => [name, { color: +color }]));
const active = new Set([0, 1, 2, 3, 4]);
const conversion = { [0xf24138]: 0xaabbcc, [0xc01204]: 0, [0x2345ab]: 0x445566 };
const fg = { 1: 0x111222, 2: 0x334455, 3: 0, 4: 0x113355, 5: 0x006699 };
const terrain = { 2: 'gold', 6: 'coal' };
const scenes = { ...terrain, 4: 'special' };
const wang = { gold: '0x2345ab', special: 'c01204', coal: '000000' };
const lookup = createBiomeLookup(true, names, new Map([[3, { color: '000003', noise_biome_edges: 0 }]]));
const settings = { enableEdgeNoise: true, recolorMaterials: true, clearSpawnPixels: true };

class Canvas {
  data!: Uint8ClampedArray;
  getContext() { return this; }
  createImageData(width: number, height: number) { return { data: new Uint8ClampedArray(width * height * 4) }; }
  putImageData(image: ImageData) { this.data = image.data.slice(); }
}
afterEach(() => { vi.unstubAllGlobals(); });

function reference(full: boolean) {
  const file = resolve(dirs[+full], 'image_processing.js');
  const source = readFileSync(file, 'utf8').replaceAll('\r\n', '\n').replace(/^import .*$/gm, '').replace(/^export /gm, '');
  const prefix = source.slice(source.indexOf(full ? 'const channelDistance' : 'const edgeNoiseOverlayExceptions'),
    source.indexOf('function createTileOverlays(')).replace(/console\.log\(.*$/gm, '');
  const input = {
    ...lookup, appSettings: settings, GENERATOR_CONFIG: config, TILE_FOREGROUND_COLORS: fg, BIOME_COLOR_TO_NAME: names,
    BIOME_COLORS_WITH_TERRAIN: active, BIOME_COLORS_WITH_TILES: active,
    MATERIAL_COLOR_CONVERSION: conversion, MATERIAL_WANG_COLORS: wang, FILL_LAYER_MATERIALS: terrain,
    FILL_BIOME_MATERIALS: scenes, CHUNK_SIZE: 512, TILE_SIZE: 10, BIOME_EDGE_NOISE_EXTENT: 42,
    WORLD_CHUNK_CENTER_Y: 14, getWorldSize, tileToWorldCoordinates,
  };
  const fields = 'createTileOverlaysCheap, edgeNoiseOverlayExceptions, transparentBackgroundExceptions, chunkAtRasterTile';
  const extra = full ? ',getTileOverlayBiome,materialDisplayColor,terrainFillColorForBiome,sceneMaterialFillColorForBiome,channelDistance' : '';
  return new Function(...Object.keys(input), prefix + '\nreturn {' + fields + extra + '};')(...Object.values(input));
}

function bands(cols: number) {
  const grid = (shift: number) => Uint32Array.from({ length: cols * 48 }, (_, i) =>
    (0xff000000 | ((i * 7 + (i % 3) * 19 + Math.floor(i / cols) * 3 + shift) % 8)) >>> 0);
  return { pixels: grid(0), heavenPixels: grid(2), hellPixels: grid(4) };
}

it('uses the two reviewed image processors and ignores unrelated imports', () => {
  const resolveInput = generationInputResolver(root, dirs);
  for (const [i, name] of ['classic', 'full'].entries()) {
    const target = resolve(root, 'src/worldgen', name + '-images.ts').replaceAll('\\', '/');
    expect(resolveInput('./image_processing.js', resolve(dirs[i], 'pixel_scene_generation.js'))).toBe(target);
    expect(resolveInput((i ? 'noita-telescope-full-pixels' : 'noita-telescope') + '/image_processing.js')).toBe(target);
  }
  expect(resolveInput('./image_processing.js', resolve(root, 'other/a.js'))).toBeUndefined();
});

it('retains RGB under transparent pixels and the final winner for duplicate palette keys', () => {
  const base = { width: 3, height: 1, pixels: new Uint32Array([1, 2, 1]) };
  const overlay = { ...base, pixels: new Uint32Array([0x123abc, 0xff102030, 0xffaabbcc]) };
  const result = packBiomePalette(base, overlay);
  const bytes = Uint8Array.from(Buffer.from(String(result[3]), 'base64'));
  expect(result.slice(0, 3)).toEqual([3, 1, -2]);
  expect([...new Uint32Array(bytes.buffer)]).toEqual([0xffaabbcc, 0xff102030, 0, 0x123abc]);
  expect(() => packBiomePalette(base, { ...overlay, width: 4 })).toThrow(/dimensions/);
  expect(() => biomePalettes({ 'data/biome_impl/biome_map.png': [3, 1, 2, 'AAAA'] }, names)).toThrow(/palette/);
  const rgba = new Uint8ClampedArray([0, 0, 0, 255, 1, 0, 0, 128, 0, 0, 1, 0]);
  makeBlackTransparent(rgba);
  expect([...rgba]).toEqual([0, 0, 0, 0, 1, 0, 0, 128, 0, 0, 1, 0]);
});

it('matches all full-edition exceptions, fill settings, signs and edge coordinates', () => {
  const old = reference(true);
  const colors = createFillColors(settings, config, wang, conversion, terrain, scenes);
  const probe = createFillPainter(settings, names, lookup.getBiomeAtWorldCoordinates);
  expect(edgeNoiseOverlayExceptions).toEqual(old.edgeNoiseOverlayExceptions);
  expect(transparentBackgroundExceptions).toEqual(old.transparentBackgroundExceptions);
  for (const i of [-950, -52, -51.2, -1, 0, 1, 51, 51.2, 52, 1000]) {
    expect(chunkAtRasterTile(i)).toBe(old.chunkAtRasterTile(i));
  }
  for (const recolor of [true, false, true]) {
    settings.recolorMaterials = recolor;
    for (const name of [...Object.keys(wang), 'unknown']) {
      expect(colors.materialDisplayColor(name)).toBe(old.materialDisplayColor(name));
    }
    for (const name of [...Object.values(names), 'missing']) {
      expect(colors.terrainFillColorForBiome(name)).toBe(old.terrainFillColorForBiome(name));
      expect(colors.sceneMaterialFillColorForBiome(name)).toBe(old.sceneMaterialFillColorForBiome(name));
    }
    for (const color of Object.keys(conversion).map(Number)) {
      expect(channelDistance(color, 0x778899)).toBe(old.channelDistance(color, 0x778899));
    }
  }
  const map = bands(70);
  for (const x of [-17920, -512, -470, -41, 0, 41.5, 42, 90, 470, 470.25, 511, 512, 17921]) {
    for (const y of [-7169, -7168, -7167, -511, -42, 0, 41, 42, 470, 471, 511, 17407, 17408, 17409]) {
      for (const noise of [false, true]) {
        expect(probe.getTileOverlayBiome(map, x, y, false, 'normal', noise))
          .toStrictEqual(old.getTileOverlayBiome(map, x, y, false, 'normal', noise));
      }
    }
  }
});

function layers(cols: number): Layer[] {
  const width = 213, mapH = 59;
  const bytes = new Uint8Array(width * (mapH + 4) * 3);
  const palette = [0, 0xffffff, 0x010101, 0xf24138, 0xc01204, 0x2345ab, 0xff00ff, 0x7e2bbb];
  for (let i = 0; i < bytes.length; i += 3) {
    const rgb = palette[((i * 7) ^ (i >>> 6)) & 7];
    bytes[i] = rgb >> 16; bytes[i + 1] = rgb >> 8; bytes[i + 2] = rgb;
  }
  const layer = { width, mapH, minX: cols - 1, minY: 13, buffer: bytes };
  const fill = { width: 52, mapH: 51, minX: 0, minY: 0, buffer: null, isFill: true };
  return [layer, { ...layer, minX: -2, minY: 47, buffer: bytes.subarray(0, mapH * width * 3) },
    { ...layer, buffer: null }, fill, { ...fill, minY: 15 }, { ...fill, minY: 47, minX: cols - 1 }];
}

it.each([false, true])('matches every overlay byte from the pinned renderer, full = %s', full => {
  vi.stubGlobal('OffscreenCanvas', Canvas);
  const original = reference(full);
  const fills = { ...createFillColors(settings, config, wang, conversion, terrain, scenes),
    ...createFillPainter(settings, names, lookup.getBiomeAtWorldCoordinates) };
  const paint = createTilePainter(settings, active, fg, conversion, full ? fills : undefined);
  for (const [ng, mode] of [[false, 'normal'], [true, 'normal'], [false, 'nightmare']] as const) {
    const width = getWorldSize(ng, mode), data = bands(width), input = layers(width);
    if (ng) data.hellPixels.fill(2);
    for (const plane of [-1, 0, 1]) for (const pw of [-1, 0, 1]) {
      settings.recolorMaterials = pw !== 1;
      settings.clearSpawnPixels = pw === 0;
      settings.enableEdgeNoise = plane !== -1;
      const before = original.createTileOverlaysCheap(data, input, pw, plane, ng, mode);
      const after = paint(data, input, pw, plane, ng, mode);
      expect(after).toHaveLength(input.length);
      for (let i = 0; i < before.length; i++) {
        const canvas = after[i] as unknown as (Canvas & { __noitamap_rawImageData: ImageData }) | null;
        if (!before[i]) { expect(canvas).toBeNull(); continue; }
        const expected = Buffer.from(before[i].data);
        expect(expected.equals(Buffer.from(canvas!.data)), 'overlay ' + [ng, mode, pw, plane, i]).toBe(true);
        canvas!.data.fill(0);
        expect(expected.equals(Buffer.from(canvas!.__noitamap_rawImageData.data))).toBe(true);
      }
    }
  }
});
