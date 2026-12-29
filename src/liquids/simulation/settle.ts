import type { MaskBounds } from '../mask-index';
import movement from '../../telescope/material-movement.json';
import { adhesive } from '../../telescope/material-flow.json';
import { solve } from './solver';
import { previewPages } from './pages';
import { FIXED_BOUNDARY, STATIC_AIR } from './boundary';

const kind = new Uint8Array(FIXED_BOUNDARY + 1);
kind.set(movement);
for (const code of adhesive) kind[code] = 2;
kind[FIXED_BOUNDARY] = 2; // Static support.
const air = kind.indexOf(1);
const withRooms = kind.slice();
withRooms[STATIC_AIR] = 1;

export interface PreviewFrame {
  edits: Uint32Array<ArrayBuffer>;
  pages: Uint16Array<ArrayBuffer>;
  partial?: boolean;
}

export async function settle(cells: Uint16Array, bounds: MaskBounds,
  cancelled: () => boolean, lighting: boolean, crop?: MaskBounds): Promise<PreviewFrame | undefined> {
  if (!(cells instanceof Uint16Array)) return;
  if (crop && (crop.x < bounds.x || crop.y < bounds.y || crop.x + crop.width > bounds.x + bounds.width ||
      crop.y + crop.height > bounds.y + bounds.height)) return;
  // Use the same gravity pass for the displayed terrain and its wet mask.
  // If the work budget runs out, keep complete bodies for this frame
  // and let the caller exclude that window from persistent reuse.
  const movement = cells.includes(STATIC_AIR) ? withRooms : kind;
  let partial = false;
  let edits = await solve(cells, bounds, bounds, movement, air, () => { partial = true; });
  if (!edits || cancelled()) return;
  // Gravity runs on the full input. Remap only the displayed edits, keeping
  // the material ID and the original static ownership at each destination.
  let overStatic: Uint8Array | undefined;
  if (crop) {
    const left = crop.x - bounds.x, top = crop.y - bounds.y;
    let kept = 0;
    for (const word of edits) {
      const index = word & 0x3fffff;
      const x = index % bounds.width - left, y = Math.floor(index / bounds.width) - top;
      if (x < 0 || y < 0 || x >= crop.width || y >= crop.height) continue;
      if (cells[index] === STATIC_AIR) (overStatic ??= new Uint8Array(edits.length))[kept] = 1;
      edits[kept++] = (word & ~0x3fffff) | (y * crop.width + x);
    }
    edits = edits.subarray(0, kept);
    if (lighting) {
      // The transferred buffer belongs to this worker. Cropping toward
      // its start leaves all unread rows intact.
      for (let y = 0; y < crop.height; y++) {
        const start = (top + y) * bounds.width + left;
        cells.copyWithin(y * crop.width, start, start + crop.width);
      }
      cells = cells.subarray(0, crop.width * crop.height);
    }
    bounds = crop;
  }
  // The optional light pass mutates its disposable grid. Keep the original
  // ownership only for edited cells so the compositor can draw spills.
  if (!crop && movement === withRooms) for (let i = 0; i < edits.length; i++) {
    if (cells[edits[i] & 0x3fffff] === STATIC_AIR)
      (overStatic ??= new Uint8Array(edits.length))[i] = 1;
  }
  const glow = lighting ? await import('./glow').then(({ liquidGlow }) =>
    liquidGlow(cells, bounds.width, edits, cancelled)).catch(() => undefined) : undefined;
  if (cancelled()) return;
  // A completed, unchanged window is reusable. Keep failed or incomplete
  // solves and an unavailable optional lighting pass eligible for retry.
  if (!edits.length && !glow?.length)
    return partial || lighting ? undefined : { edits, pages: new Uint16Array() };
  // Pack in the worker. Never apply wet-mask edits without their color pages.
  const pages = previewPages(bounds, edits, glow, overStatic);
  return pages && { edits, pages, partial };
}
