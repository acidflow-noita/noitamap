import type { MaskBounds } from '../liquids/mask-index';
import { PREVIEW_ROWS, STATIC_WET_FLAG } from '../liquids/simulation/pages';

export type TerrainSpill = { bounds: MaskBounds; areas: MaskBounds[]; row: number };

// The metadata texture reserves space for a maximum-size preview. Pack
// smaller windows consecutively in that same space. Saved windows replay
// the immutable pages by identity, so a return needs no upload or GPU
// error round trip. Wrapping invalidates all addresses *before* writing.
export class TerrainPageUploads {
  private next = 2; // Keep the two palette rows intact.
  private rows = new WeakMap<Uint16Array, number>();
  constructor(readonly texture: WebGLTexture) {}

  upload(gl: WebGL2RenderingContext, pages: Uint16Array): number {
    const height = pages.length / 2048;
    if (!Number.isInteger(height) || height <= 6 || height > PREVIEW_ROWS - 2) return 0;
    const hit = this.rows.get(pages);
    if (hit) return hit;
    if (this.next + height > PREVIEW_ROWS) {
      this.next = 2;
      this.rows = new WeakMap();
    }
    const row = this.next;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, 512, height, gl.RGBA_INTEGER, gl.UNSIGNED_SHORT, pages);
    if (gl.getError() !== gl.NO_ERROR) return 0;
    this.rows.set(pages, row);
    this.next += height;
    return row;
  }
}

// One tight rectangle per affected 512px chunk. Walk only the allocated
// material pages. A lighting page also carries two planes of arbitrary RGB
// words, which must never be interpreted as cell flags.
export function terrainSpill(bounds: MaskBounds, pages: Uint16Array, row = 2): TerrainSpill | undefined {
  const columns = bounds.width >> 4, count = columns * (bounds.height >> 4);
  const header = 6 * 2048;
  if (!count || count > header || pages.length <= header) return;
  let chunks: Map<string, MaskBounds> | undefined;
  for (let key = 0; key < count; key++) {
    const page = pages[key] & 0x7fff;
    if (!page) continue;
    const start = header + (page - 1) * 256;
    if (start + 256 > pages.length) return;
    let left = 16, right = 0, top = 16, bottom = 0;
    for (let p = 0; p < 256; p++) {
      const code = pages[start + p];
      if (!(code & STATIC_WET_FLAG)) continue;
      const x = p & 15, y = p >> 4;
      left = Math.min(left, x); right = Math.max(right, x + 1);
      top = Math.min(top, y); bottom = Math.max(bottom, y + 1);
    }
    if (!right) continue;
    const x = bounds.x + (key % columns) * 16, y = bounds.y + Math.floor(key / columns) * 16;
    const id = (x >> 9) + ',' + (y >> 9);
    chunks ??= new Map();
    const box = chunks.get(id);
    if (!box) chunks.set(id, { x: x + left, y: y + top, width: right - left, height: bottom - top });
    else {
      const endX = Math.max(box.x + box.width, x + right), endY = Math.max(box.y + box.height, y + bottom);
      box.x = Math.min(box.x, x + left); box.y = Math.min(box.y, y + top);
      box.width = endX - box.x; box.height = endY - box.y;
    }
  }
  return chunks && { bounds, areas: [...chunks.values()], row };
}

// Rectangles only limit shader work. The fragment checks the exact cell in
// the material texture, including the one-pixel guard for fractional cameras.
export function spillRects(spill: TerrainSpill, view: MaskBounds & { scale: number }) {
  const { x, y, width, height, scale } = view;
  const rects: MaskBounds[] = [];
  if (!Number.isFinite(scale) || scale <= 0) return rects;
  for (const box of spill.areas) {
    const left = Math.max(0, Math.floor((box.x - x) / scale) - 1);
    const top = Math.max(0, Math.floor((box.y - y) / scale) - 1);
    const right = Math.min(width, Math.ceil((box.x + box.width - x) / scale) + 1);
    const bottom = Math.min(height, Math.ceil((box.y + box.height - y) / scale) + 1);
    if (right > left && bottom > top)
      rects.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  return rects;
}
