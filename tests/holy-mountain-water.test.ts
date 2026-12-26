import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { sourceBytes } from './helpers/source-bytes';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { decodeLiquidMask } from '../src/liquids/mask-codec';
import { LiquidMaskIndex } from '../src/liquids/mask-index';
import { decodePngToRgba } from '../src/telescope/png-decode';
import { MATERIAL_NAMES_BY_ID, WANG_COLOR_TO_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import regular from '../src/liquids/holy-mountain-water.json';

import ngPlus from '../src/liquids/holy-mountain-water-ng-plus.json';
import nightmare from '../src/liquids/holy-mountain-water-nightmare.json';
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
function png(path: string) {
  const bytes = readFileSync(new URL(`../${path}`, import.meta.url));
  return decodePngToRgba(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
}

describe.each([
  { mode: 'Regular', manifest: regular, map: 'biome_map.png', count: 36, total: 174114 },
  { mode: 'NG+', manifest: ngPlus, map: 'biome_map_newgame_plus.png', count: 24, total: 116076 },
  { mode: 'Nightmare', manifest: nightmare, map: 'biome_map_nightmare.png', count: 24, total: 116076 },
])('$mode Holy Mountain water mask', ({ manifest, map, count, total }) => {
  const compressed = readFileSync(new URL(`../${manifest.artifact.path}`, import.meta.url));
  const raw = gunzipSync(compressed), blocks = decodeLiquidMask(raw), index = new LiquidMaskIndex(blocks);
  const { worldWidth } = manifest.capture;
  function mask(x: number, y: number, width: number, height: number) {
    const pixels = new Uint8Array(width * height); index.paint(pixels, { x, y, width, height }); return pixels;
  }

  it('has bounded size, verified sources and the expected number of pool sections', () => {
    expect(compressed.byteLength).toBeLessThan(2048);
    expect(hash(compressed)).toBe(manifest.artifact.sha256);
    expect(hash(raw)).toBe(manifest.artifact.rawSha256);
    expect(blocks).toHaveLength(count);
    expect(blocks.reduce((n, block) => n + [...block.runs].filter((_, i) => i % 3 === 2).reduce((a, b) => a + b, 0), 0)).toBe(total);
    for (const source of manifest.sourceChecks)
      expect(hash(sourceBytes(source.path)), source.path).toBe(source.sha256);
  });

  it('matches only authored water in every lower Holy Mountain room at the Lua offset', () => {
    const biome = png(`lib/noita-telescope-vm/data/biome_maps/${map}`);
    const materials = new Map<number, string>((WANG_COLOR_TO_ID as [number, number][])
      .map(([color, id]) => [color, MATERIAL_NAMES_BY_ID[id]]));
    const rooms = new Map([[0x93cb4c, 'altar'], [0x93cb4d, 'altar_left'],
      [0x93cb4e, 'altar_right'], [0x93cb4f, 'altar_right_snowcastle'], [0x93cb5a, 'altar_right_snowcastle']]);
    let waterPixels = 0;
    for (let p = 0; p < biome.width * biome.height; p++) {
      const i = p * 4, room = rooms.get((biome.data[i] << 16) | (biome.data[i + 1] << 8) | biome.data[i + 2]);
      if (!room) continue;
      const scene = png(`lib/noita-telescope-vm/data/pixel_scenes/temple/${room}.png`);
      const expected = new Uint8Array(scene.width * scene.height);
      for (let n = 0; n < expected.length; n++) {
        const j = n * 4, rgb = (scene.data[j] << 16) | (scene.data[j + 1] << 8) | scene.data[j + 2];
        expected[n] = scene.data[j + 3] && materials.get(rgb) === 'water' ? 255 : 0;
      }
      const x = (p % biome.width) * 512 - worldWidth / 2, y = (Math.floor(p / biome.width) - 14) * 512 + 260;
      for (const offset of [-worldWidth, 0, worldWidth]) {
        expect(Buffer.from(mask(x + offset, y, scene.width, scene.height)).equals(Buffer.from(expected)),
          `${room} at ${x + offset},${y}`).toBe(true);
        waterPixels += expected.filter(Boolean).length;
      }
    }
    expect(waterPixels).toBe(total); // Accounts for every enabled pixel, with no extras elsewhere.
    expect(mask(-571, 1401, 183, 1).some(Boolean)).toBe(false);
    expect(mask(-571, 1402, 183, 1).some(Boolean)).toBe(true);
  });

  it.each([-worldWidth, 0, worldWidth])('leaves portal basins, teleportation cups and other liquids still in world %s', offset => {
    for (const [x, y, width, height] of [[-1536, 984, 3584, 300], [528, 1984, 200, 120],
      [-4096, 13312, 512, 512], [-5120, 512, 512, 512], [-14848, 512, 512, 512]])
      expect(mask(x + offset, y, width, height).some(Boolean), `${x + offset},${y}`).toBe(false);
  });
});
