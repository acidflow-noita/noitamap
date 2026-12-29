import type { MaskBounds } from '../liquids/mask-index';
import { STATIC_WET_FLAG } from '../liquids/simulation/pages';

export type TerrainSpill = { bounds: MaskBounds; areas: MaskBounds[] };

// One tight rectangle per affected 512px chunk. Walk only the allocated
// material pages. A lighting page also carries two planes of arbitrary RGB
// words, which must never be interpreted as cell flags.
export function terrainSpill(bounds: MaskBounds, pages: Uint16Array): TerrainSpill | undefined {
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
  return chunks && { bounds, areas: [...chunks.values()] };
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
