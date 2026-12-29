import type { MaskBounds } from '../mask-index';
import movement from '../../telescope/material-movement.json';
import { solve } from './solver';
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
  cancelled: () => boolean, liquids: boolean): Promise<PreviewFrame | undefined> {
  if (!(cells instanceof Uint16Array)) return;
  const edits = await solve(cells, bounds, bounds, liquids ? kind : powder, air);
  if (!edits || cancelled()) return;
  const glow = liquids ? await import('./glow').then(({ liquidGlow }) =>
    liquidGlow(cells, bounds.width, edits, cancelled)).catch(() => undefined) : undefined;
  if (cancelled() || (!edits.length && !glow?.length)) return;
  // Pack in the worker. Never apply wet-mask edits without their color pages.
  const pages = previewPages(bounds, edits, glow);
  return pages && { edits, pages };
}
