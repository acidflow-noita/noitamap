/** Adapted from noita-telescope, copyright 2026 Lymm, MIT.
 * See ../telescope/starting-equipment/LICENSE.txt. */
import type { BiomeLayout } from './biome-layout';
import { getWorldSize, tileToWorldCoordinates } from './generation-utils';

export type Bands = Omit<BiomeLayout, 'orbs'>;
export type Layer = {
  width: number; mapH: number; minX: number; minY: number; isFill?: boolean;
  buffer: Uint8Array | Uint8ClampedArray | null;
};
type Settings = Record<string, unknown>;
export type Raster = {
  bands: Bands; grid: Uint32Array; cols: number; solid: Uint32Array; ng: boolean; mode: string;
};
type Fill = {
  terrainFillColor(color: number): number | undefined;
  paintFill(target: Uint32Array, layer: Layer, world: Raster, x: number, y: number): void;
};

export const opaque = (color: number) =>
  0xff000000 | (color & 255) << 16 | color & 0xff00 | color >> 16 & 255;

function wrap(value: number, size: number) {
  const n = value % size;
  return n < 0 ? n + size : n;
}

/** Only the first four rows of RGB input are overscan. A biome cell
 * spans 51 or 52 visible tiles. Compute its column bounds once per layer
 * and skip an entire run when that cell cannot receive a tile. */
function paintTiles(target: Uint32Array, layer: Layer, world: Raster, x0: number, y0: number,
  gray: Uint32Array, enabled: Uint8Array, conversions: Record<number, number>, clear: boolean) {
  const { cols, solid } = world, { width, mapH } = layer, src = layer.buffer!;
  const shiftedX = x0 + cols * 256;
  const ends: number[] = [], columns: number[] = [];
  for (let x = 0; x < width;) {
    const cell = Math.floor((shiftedX + x * 10) / 512);
    columns.push(wrap(cell, cols));
    const next = Math.ceil(((cell + 1) * 512 - shiftedX) / 10);
    if (!(next > x)) throw new RangeError('Invalid tile overlay origin');
    x = Math.min(width, next);
    ends.push(x);
  }
  for (let y = 0; y < mapH; y++) {
    const row = cols * wrap(Math.floor((y0 + 7168 + y * 10) / 512), 48);
    let x = 0;
    for (let k = 0; k < ends.length; k++) {
      const cell = row + columns[k], end = ends[k];
      const fill = solid[cell], pass = enabled[cell];
      if (!fill && !pass) { x = end; continue; }
      let dest = y * width + x, i = (dest + 4 * width) * 3;
      const foreground = gray[cell];
      for (; x < end; x++, dest++, i += 3) {
        const r = src[i], g = src[i + 1], b = src[i + 2];
        if (!(r | g | b)) continue;
        if (fill) target[dest] = fill;
        else if (r === g && g === b) target[dest] = foreground;
        else {
          const material = pass === 2 && conversions[r << 16 | g << 8 | b];
          if (material) target[dest] = opaque(material);
          else if (!clear) target[dest] = 0xff000000 | b << 16 | g << 8 | r;
        }
      }
    }
  }
}

export function createTilePainter(settings: Settings, active: Set<number>, foregrounds: Record<number, number>,
  conversions: Record<number, number>, fill?: Fill) {
  return function createTileOverlaysCheap(bands: Bands, layers: Layer[], pw: number, plane: number,
    ng: boolean, mode = 'normal') {
    const grid = plane < 0 ? bands.heavenPixels : plane > 0 ? bands.hellPixels : bands.pixels;
    const cols = getWorldSize(ng, mode);
    const solid = new Uint32Array(cols * 48), gray = new Uint32Array(cols * 48), enabled = new Uint8Array(cols * 48);
    const world = { bands, grid, cols, solid, ng, mode };
    // The bridge may tweak foregrounds, and settings can change between jobs.
    // Resolve them once per cell for the lifetime of this draw only.
    for (let i = 0; i < solid.length; i++) {
      const color = grid[i] & 0xffffff;
      const material = fill?.terrainFillColor(color);
      if (material !== undefined) solid[i] = opaque(material);
      else if (active.has(color)) {
        enabled[i] = color && settings.recolorMaterials ? 2 : 1;
        if (foregrounds[color]) gray[i] = opaque(foregrounds[color]);
      }
    }
    return layers.map(layer => {
      const isFill = fill && layer.isFill;
      if (!isFill && !layer.buffer) return null;
      const { width, mapH } = layer;
      const canvas = new OffscreenCanvas(width, mapH);
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      const image = ctx.createImageData(width, mapH);
      const pixels = new Uint32Array(image.data.buffer);
      const { x, y } = tileToWorldCoordinates(layer.minX, layer.minY, 0, 0, pw, plane, ng, mode);
      if (isFill) fill.paintFill(pixels, layer, world, x, y);
      else paintTiles(pixels, layer, world, x, y, gray, enabled, conversions, !!settings.clearSpawnPixels);
      ctx.putImageData(image, 0, 0);
      // The encoder owns the sole reference after this draw. putImageData
      // already copied the bytes to the canvas, which can be edited safely.
      (canvas as OffscreenCanvas & { __noitamap_rawImageData?: ImageData }).__noitamap_rawImageData = image;
      return canvas;
    });
  };
}
