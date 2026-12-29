import type { MaskBounds } from '../mask-index';
import movement from '../../telescope/material-movement.json';
import { solve } from './solver';
export { warmSolver } from './solver';
import { powderKinds } from './powder';
import { previewPages } from './pages';
import { FIXED_BOUNDARY } from './boundary';

const kind = new Uint8Array(FIXED_BOUNDARY + 1);
kind.set(movement);
kind[FIXED_BOUNDARY] = 2; // Static support.
const powder = powderKinds(kind);
const air = kind.indexOf(1);

export interface PreviewFrame {
  edits: Uint32Array<ArrayBuffer>;
  pages: Uint16Array<ArrayBuffer>;
}

export async function settle(cells: Uint16Array, bounds: MaskBounds,
  cancelled: () => boolean, lighting: boolean): Promise<PreviewFrame | undefined> {
  if (!(cells instanceof Uint16Array)) return;
  // Use the same gravity pass for the displayed terrain and its wet mask.
  // A clipped ocean can exhaust the work budget. Keep isolated dry piles
  // in that case without ever passing a partial fluid result to the GPU.
  const edits = await solve(cells, bounds, bounds, kind, air, powder);
  if (!edits || cancelled()) return;
  const glow = lighting ? await import('./glow').then(({ liquidGlow }) =>
    liquidGlow(cells, bounds.width, edits, cancelled)).catch(() => undefined) : undefined;
  if (cancelled() || (!edits.length && !glow?.length)) return;
  // Pack in the worker. Never apply wet-mask edits without their color pages.
  const pages = previewPages(bounds, edits, glow);
  return pages && { edits, pages };
}
