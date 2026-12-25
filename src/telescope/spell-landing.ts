import supports from './spell-supports.json';

const solid = new Uint8Array(supports[supports.length - 1] + 1);
for (const id of supports) solid[id] = 1;

// SimplePhysics stops one pixel above the first supporting cell. Preserve
// the spawn when embedded, on unsupported terrain, or over an open shaft.
export const MAX_CARD_FALL = 2048;
export const SCENE_SUPPORT = -2;
export function landingY(x: number, y: number, materialAt: (x: number, y: number) => number): number {
  const last = Math.min(y + MAX_CARD_FALL, y < -7168 ? -7169 : 41983);
  for (let row = y; row <= last; row++) {
    const id = materialAt(x, row);
    if (id === SCENE_SUPPORT || solid[id]) return row > y ? row - 1 : y;
    if (!(id >= 0 && id < solid.length)) return y;
  }
  return y;
}
