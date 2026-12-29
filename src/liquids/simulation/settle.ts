import type { MaskBounds } from '../mask-index';
import movement from '../../telescope/material-movement.json';
import { solve } from './solver';

const kind = Uint8Array.from(movement);
const air = kind.indexOf(1);

export async function settle(cells: Uint16Array, bounds: MaskBounds) {
  if (!(cells instanceof Uint16Array)) return;
  return solve(cells, bounds, bounds, kind, air);
}
