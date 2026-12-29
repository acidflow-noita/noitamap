import type { MaskBounds } from '../mask-index';
import movement from '../../telescope/material-movement.json';
import { solve } from './solver';
import { powderKinds } from './powder';
import { previewPages } from './pages';
import { FIXED_BOUNDARY, STATIC_AIR } from './boundary';

const kind = new Uint8Array(FIXED_BOUNDARY + 1);
kind.set(movement);
kind[FIXED_BOUNDARY] = 2; // Static support.
const powder = powderKinds(kind);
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
  // A clipped ocean can exhaust the work budget. Keep isolated dry piles
  // in that case without ever passing a partial fluid result to the GPU.
  const movement = cells.includes(STATIC_AIR) ? withRooms : kind;
  let partial = false;
  const edits = await solve(cells, bounds, bounds, movement, air, () => { partial = true; return powder; });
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
  if (cancelled() || (!edits.length && !glow?.length)) return;
  // Pack in the worker. Never apply wet-mask edits without their color pages.
  const pages = previewPages(bounds, edits, glow, overStatic);
  return pages && { edits, pages, partial };
}
