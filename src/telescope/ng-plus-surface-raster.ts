import { ngPlusSurfaceField } from './ng-plus-surface-field';
import type { SkyRect } from '../sky/parallax';
import { cacheMaterialAt } from './material-cache';
import type { NGPlusSurfaceLandmarkMask } from './ng-plus-surface-landmarks';
import type { StaticTerrainMask } from './static-terrain-mask';
import { compositeTerrain } from './terrain-backgrounds';
import { createTerrainEdges } from './terrain-edges';
import { writeRGBA } from './terrain-scenes';
import { buildMatColorTable } from 'noita-telescope-full-pixels/gl/engine_resources.js';
import { initMaterialAtlas, materialTexelRGBA } from 'noita-telescope-full-pixels/gl/material_atlas.js';

const CAPTURE_SKY = 0xff000000;

/** Preserve the captured art at the world pixel chosen for each output sample. */
function preserveLandmarks(data: Uint8ClampedArray, masks: StaticTerrainMask[], x: number, y: number,
  width: number, height: number, step: number) {
  for (const mask of masks) {
    const left = Math.max(0, Math.ceil((mask.x - x) / step));
    const top = Math.max(0, Math.ceil((mask.y - y) / step));
    const right = Math.min(width, Math.ceil((mask.x + mask.width - x) / step));
    const bottom = Math.min(height, Math.ceil((mask.y + mask.height - y) / step));
    for (let row = top; row < bottom; row++) {
      const start = (y + row * step - mask.y) * mask.width + x - mask.x;
      for (let col = left; col < right; col++) {
        const bit = start + col * step, index = bit >> 3;
        if (((mask.bits[index] | (mask.airBits?.[index] ?? 0)) & (1 << (bit & 7))) !== 0) {
          const offset = (row * width + col) * 4;
          data.fill(0, offset, offset + 4);
        }
      }
    }
  }
}

/** Render only the Hills cells that the NG+ Lua map assigned another surface. */
export async function createNGPlusSurfaceRaster(seed: number, pixels: Uint32Array, cells: Uint16Array,
  landmarks: NGPlusSurfaceLandmarkMask[], paintSky?: (rect: SkyRect, alpha: Uint8Array) => Uint8ClampedArray) {
  const { owns, surfaceMaterialAt, mapWidth, biomeData } = ngPlusSurfaceField(seed, pixels, cells, landmarks);
  const { materialAt } = cacheMaterialAt(surfaceMaterialAt);
  const gen = { seed, isNGP: true, gameMode: 'normal', tileLayers: [], biomeData };
  const [atlas, edges] = await Promise.all([initMaterialAtlas(), createTerrainEdges(gen, {}, mapWidth, materialAt)]);
  const colors = buildMatColorTable(atlas).data;

  return (x: number, y: number, width: number, height: number, step: number): Uint8ClampedArray => {
    const data = new Uint8ClampedArray(width * height * 4);
    const firstX = x + Math.floor(step / 2), firstY = y + Math.floor(step / 2);
    // At coarse levels neighboring samples can be entire chunks apart.
    // Only native texels share the edge pass's spatial material cache.
    const sample = step === 1 ? materialAt : surfaceMaterialAt;
    let hasMaterial = false;
    let sky: Uint8Array | undefined;
    for (let row = 0; row < height; row++) {
      const sy = firstY + row * step;
      for (let col = 0; col < width; col++) {
        const sx = firstX + col * step;
        if (!owns(sx, sy)) continue;
        // Noise, material texture coordinates and edge stamps all use absolute
        // coordinates even though the layout repeats in parallel worlds.
        const id = sample(sx, sy);
        if (id < 0) continue;
        const offset = (row * width + col) * 4;
        data[offset + 3] = 255;
        if (id === 0) {
          if (paintSky) (sky ??= new Uint8Array(width * height))[offset / 4] = 255;
          continue;
        }
        hasMaterial = true;
        const p = id * 4, entry = colors[p] & 255;
        const rgba = entry ? materialTexelRGBA(atlas, entry, sx, sy)
          : (((colors[p] >>> 8) << 24) | (colors[p + 1] << 16) | (colors[p + 2] << 8) | colors[p + 3]) >>> 0;
        if (rgba !== -1) writeRGBA(data, offset, compositeTerrain(rgba, CAPTURE_SKY));
      }
    }
    if (sky && paintSky) {
      const rgba = paintSky({ x, y, width, height, step }, sky);
      const colors = new Uint32Array(rgba.buffer, rgba.byteOffset, sky.length);
      const output = new Uint32Array(data.buffer);
      for (let i = 0; i < sky.length; i++) {
        if (sky[i]) output[i] = colors[i];
      }
    }
    if (step === 1 && hasMaterial) edges.paint(data, x, y, width, height, owns);
    preserveLandmarks(data, landmarks, firstX, firstY, width, height, step);
    return data;
  };
}
