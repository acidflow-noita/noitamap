import Flatbush from 'flatbush';
import { paintMaskBlock, type LiquidMaskBlock } from './mask-codec';

export interface MaskBounds { x: number; y: number; width: number; height: number }
export const MAX_MASK_PIXELS = 16 * 1024 * 1024;
export function assertMaskBounds(bounds: MaskBounds) {
  if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger) || bounds.width < 1 || bounds.height < 1 ||
    bounds.width * bounds.height > MAX_MASK_PIXELS) throw new Error('Liquid mask viewport exceeds budget');
}
export class LiquidMaskIndex {
  private index: Flatbush | null;
  constructor(private blocks: readonly LiquidMaskBlock[]) {
    this.index = blocks.length ? new Flatbush(blocks.length) : null;
    for (const block of blocks) this.index!.add(block.x, block.y, block.x + block.width, block.y + block.height);
    this.index?.finish();
  }
  paint(pixels: Uint8Array, bounds: MaskBounds) {
    for (const id of this.index?.search(bounds.x, bounds.y, bounds.x + bounds.width, bounds.y + bounds.height) ?? [])
      paintMaskBlock(this.blocks[id], pixels, bounds.x, bounds.y, bounds.width, bounds.height);
  }
}

/** Find/crop occupied pixels off the draw thread. Empty views allocate no GPU textures. */
export function cropLiquidMask(pixels: Uint8Array, bounds: MaskBounds, exclusions: readonly MaskBounds[] = [], interior = false) {
  assertMaskBounds(bounds);
  if (pixels.length !== bounds.width * bounds.height) throw new Error('Invalid viewport liquid mask');
  for (const rect of exclusions) {
    const x0 = Math.max(0, Math.floor(rect.x - bounds.x)), x1 = Math.min(bounds.width, Math.ceil(rect.x + rect.width - bounds.x));
    const y0 = Math.max(0, Math.floor(rect.y - bounds.y)), y1 = Math.min(bounds.height, Math.ceil(rect.y + rect.height - bounds.y));
    if (x1 <= x0 || y1 <= y0) continue;
    for (let y = y0; y < y1; y++) pixels.fill(0, y * bounds.width + x0, y * bounds.width + x1);
  }
  const wet = occupiedMaskBounds(pixels, bounds, bounds);
  if (!wet) return null;
  const { width, height } = wet, left = wet.x - bounds.x, top = wet.y - bounds.y;
  const cropped = new Uint8Array(width * height);
  if (interior) {
    // The terrain and the frozen animation crop are rounded independently.
    // A subpixel difference can otherwise sample rock or air at a shoreline.
    // Require the entire 3x3 neighborhood for both ends of the refraction.
    // Only the animation mask is inset. The displayed volume stays intact.
    const stride = bounds.width;
    for (let y = 1; y < height - 1; y++) {
      let i = (top + y) * stride + left + 1;
      for (let x = 1; x < width - 1; x++, i++) {
        if (!pixels[i]) continue;
        cropped[y * width + x] = pixels[i - 1] & pixels[i + 1] &
          pixels[i - stride - 1] & pixels[i - stride] & pixels[i - stride + 1] &
          pixels[i + stride - 1] & pixels[i + stride] & pixels[i + stride + 1];
      }
    }
    if (!cropped.includes(255)) return null;
  } else for (let y = 0; y < height; y++)
    cropped.set(pixels.subarray((top + y) * bounds.width + left, (top + y) * bounds.width + left + width), y * width);
  return { ...wet, pixels: cropped };
}

// A cached region can contain several pools outside the camera. Find the
// tight rectangle of the wet cells inside it without copying the mask.
export function occupiedMaskBounds(pixels: Uint8Array, bounds: MaskBounds, view: MaskBounds): MaskBounds | null {
  const x0 = Math.max(0, view.x - bounds.x), x1 = Math.min(bounds.width, view.x + view.width - bounds.x);
  const y0 = Math.max(0, view.y - bounds.y), y1 = Math.min(bounds.height, view.y + view.height - bounds.y);
  if (x1 <= x0 || y1 <= y0) return null;
  let left = x1, right = x0, top = y1, bottom = y0;
  for (let y = y0; y < y1; y++) {
    const offset = y * bounds.width;
    const row = pixels.subarray(offset + x0, offset + x1);
    const start = row.indexOf(255);
    if (start < 0) continue;
    left = Math.min(left, x0 + start); right = Math.max(right, x0 + row.lastIndexOf(255) + 1);
    top = Math.min(top, y); bottom = y + 1;
  }
  if (right <= left || bottom <= top) return null;
  return { x: bounds.x + left, y: bounds.y + top, width: right - left, height: bottom - top };
}
