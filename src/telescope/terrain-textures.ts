/*!
 * Adapted from noita-telescope-vm/js/gl/textures.js and indirection.js.
 * MIT License
 *
 * Copyright (c) 2026 Lymm
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { EDGE_SIGNS } from 'noita-telescope-full-pixels/edge_noise.js';
import { terrainNoiseTexels } from './terrain-noise';

type GL = WebGL2RenderingContext;
type Pixels = Uint8Array | Uint16Array | Int32Array | Float32Array;
type Size = { width: number; height: number };
type Table<T extends Pixels> = Size & { data: T };
type Region = {
  atlasX: number; atlasY: number; width: number; mapH: number;
  worldOriginX: number; worldOriginY: number; flags: number; biomeColor: number;
};

const formats = {
  R8UI: ['RED_INTEGER', 'UNSIGNED_BYTE', 1, Uint8Array],
  R16UI: ['RED_INTEGER', 'UNSIGNED_SHORT', 1, Uint16Array],
  R32F: ['RED', 'FLOAT', 1, Float32Array],
  RG16UI: ['RG_INTEGER', 'UNSIGNED_SHORT', 2, Uint16Array],
  RGBA8: ['RGBA', 'UNSIGNED_BYTE', 4, Uint8Array],
  RGBA8UI: ['RGBA_INTEGER', 'UNSIGNED_BYTE', 4, Uint8Array],
  RGBA16UI: ['RGBA_INTEGER', 'UNSIGNED_SHORT', 4, Uint16Array],
  RGBA32I: ['RGBA_INTEGER', 'INT', 4, Int32Array],
  RGBA32F: ['RGBA', 'FLOAT', 4, Float32Array],
} as const;

// The native GLES adapter forwards the data pointer. Reject malformed views
// before a driver can read a shorter buffer than the dimensions require.
function upload(gl: GL, format: keyof typeof formats, width: number, height: number, data: Pixels) {
  const [external, type, components, ArrayType] = formats[format];
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height < 0 ||
      !(data instanceof ArrayType) || data.length !== width * height * components)
    throw new RangeError('Invalid terrain texture layout');
  const texture = gl.createTexture();
  if (!texture) throw new Error('Could not allocate terrain texture');
  const target = gl.TEXTURE_2D;
  try {
    gl.bindTexture(target, texture);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(target, 0, gl[format], width, height, 0, gl[external], gl[type], data);
    return texture;
  } catch (error) {
    // The caller cannot yet have registered this handle with its owner.
    gl.deleteTexture(texture);
    throw error;
  }
}

export function createIndirectionTexture(gl: GL, table: Size & { slots: Uint16Array; flags: Uint8Array }) {
  const { width, height, slots, flags } = table;
  if (slots.length !== width * height || flags.length !== slots.length)
    throw new RangeError('Invalid terrain indirection');
  const packed = new Uint16Array(slots.length * 2);
  for (let i = 0; i < slots.length; ++i) {
    packed[i * 2] = slots[i];
    packed[i * 2 + 1] = flags[i];
  }
  return upload(gl, 'RG16UI', width, height, packed);
}

export function createRegionMetaTexture(gl: GL, regions: readonly Region[]) {
  const data = new Int32Array(regions.length * 8);
  let offset = 0;
  for (const r of regions) {
    data[offset++] = r.atlasX;
    data[offset++] = r.atlasY;
    data[offset++] = r.width;
    data[offset++] = r.mapH;
    data[offset++] = r.worldOriginX;
    data[offset++] = r.worldOriginY;
    data[offset++] = r.flags;
    data[offset++] = r.biomeColor;
  }
  return upload(gl, 'RGBA32I', 2, regions.length, data);
}

export function createMaterialMetaTexture(gl: GL, atlas: { meta: Uint16Array }, colors: { data: Uint16Array }, rows = 2) {
  // Row zero is indexed by atlas entry. Row one is indexed by material ID.
  const row = 512 * 4, data = new Uint16Array(row * rows);
  data.set(atlas.meta.subarray(0, row));
  data.set(colors.data.subarray(0, row), row);
  return upload(gl, 'RGBA16UI', 512, rows, data);
}

export function createNoiseTexture(gl: GL, table: Table<Uint8Array>) {
  return upload(gl, 'RGBA8UI', 256, 512, terrainNoiseTexels(table, EDGE_SIGNS));
}

export const createRegionAtlasTexture = (gl: GL, image: Table<Uint8Array>) =>
  upload(gl, 'R8UI', image.width, image.height, image.data);
export const createMaterialAtlasTexture = (gl: GL, image: Table<Uint8Array>) =>
  upload(gl, 'RGBA8UI', image.width, image.height, image.data);
export const createChunkTexture = (gl: GL, image: Size & { chunk: Uint8Array }) =>
  upload(gl, 'RGBA8UI', image.width, image.height, image.chunk);
export const createForegroundTexture = (gl: GL, image: Size & { fg: Uint8Array }) =>
  upload(gl, 'RGBA8UI', image.width, image.height, image.fg);
export const createPaletteTexture = (gl: GL, bytes: Uint8Array) =>
  upload(gl, 'RGBA8', 256, 1, bytes);
export const createPaletteMaterialTexture = (gl: GL, bytes: Uint8Array) =>
  upload(gl, 'R8UI', 256, 2, bytes);
export const createFillMaterialTexture = (gl: GL, bytes: Uint8Array, width: number) =>
  upload(gl, 'R8UI', width, bytes.length / width, bytes);
export const createCoverageLatticeTexture = (gl: GL, { GW, GH, cov }: { GW: number; GH: number; cov: Float32Array }) =>
  upload(gl, 'R32F', GW, GH, cov);
export const createMaterialLatticeTexture = (gl: GL, { GW, GH, mat }: { GW: number; GH: number; mat: Uint16Array }) =>
  upload(gl, 'R16UI', GW, GH, mat);
export const createEngineChunkTexture = (gl: GL, image: Size & { chunk: Uint16Array }) =>
  upload(gl, 'R16UI', image.width, image.height, image.chunk);
export const createR32FTexture = (gl: GL, image: Table<Float32Array>) =>
  upload(gl, 'R32F', image.width, image.height, image.data);
export const createFloatTableTexture = (gl: GL, image: Table<Float32Array>) =>
  upload(gl, 'RGBA32F', image.width, image.height, image.data);

export function updatePaletteTexture(gl: GL, texture: WebGLTexture, bytes: Uint8Array) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 1024) throw new RangeError('Invalid terrain palette');
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
}

export function deleteTerrainTextures(gl: GL, textures: Record<string, WebGLTexture>) {
  for (const texture of Object.values(textures)) if (texture) gl.deleteTexture(texture);
}

export function maxTextureSize(gl: GL): number {
  return gl.getParameter(gl.MAX_TEXTURE_SIZE);
}
