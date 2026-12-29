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
  cancelled: () => boolean, lighting: boolean): Promise<PreviewFrame | undefined> {
  if (!(cells instanceof Uint16Array)) return;
  // Use the same gravity pass for the displayed terrain and its wet mask.
  // If the work budget runs out, keep complete bodies for this frame
  // and let the caller exclude that window from persistent reuse.
  const movement = cells.includes(STATIC_AIR) ? withRooms : kind;
  let partial = false;
  const edits = await solve(cells, bounds, bounds, movement, air, () => { partial = true; });
  if (!edits || cancelled()) return;
  // The optional light pass mutates its disposable grid. Keep the original
  // ownership only for edited cells so the compositor can draw spills.
  let overStatic: Uint8Array | undefined;
  if (movement === withRooms) for (let i = 0; i < edits.length; i++) {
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
