import type { MarkerItem } from './marker-projection';
import { MAX_CARD_FALL } from './spell-landing';

// World-local X fits a signed short. The three vertical planes need
// 17 bits for spawn Y. Store the drop in the remaining 15 bits. A saved
// position matches by world and spawn, independent of marker order.
const base = 31744, stride = 1 << 17;
export type SpellLandings = Record<number, string>;

export function saveSpellLandings(items: readonly MarkerItem[], worldSize: number): SpellLandings {
  const result: SpellLandings = {};
  for (const { poi, pw, osdX, osdY } of items) {
    const y = poi.spellSpawnY;
    if (y === undefined || osdY === y) continue;
    const x = osdX - pw * worldSize * 512, drop = osdY - y;
    if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(drop) || x < -32768 || x > 32767 ||
      y < -base || y >= 41984 || drop < 1 || drop >= MAX_CARD_FALL) throw Error('Invalid spell landing');
    const word = y + base + drop * stride;
    result[pw] = (result[pw] ?? '') + String.fromCharCode(x & 255, x >> 8 & 255,
      word & 255, word >> 8 & 255, word >> 16 & 255, word >>> 24);
  }
  for (const pw of Object.keys(result)) result[+pw] = btoa(result[+pw]);
  return result;
}

export function savedSpellFloor(records: SpellLandings, worldSize: number) {
  const positions = new Map<number, number>();
  for (const [world, text] of Object.entries(records)) {
    if (!Number.isSafeInteger(+world) || typeof text !== 'string' || text.length > 1024 * 1024) continue;
    let data: string;
    try { data = atob(text); } catch { continue; }
    if (data.length % 6) continue;
    const view = new DataView(Uint8Array.from(data, c => c.charCodeAt(0)).buffer);
    for (let i = 0; i < data.length; i += 6) {
      const x = view.getInt16(i, true) + +world * worldSize * 512;
      const word = view.getUint32(i + 2, true), y = (word & (stride - 1)) - base, drop = word >>> 17;
      if (drop > 0 && drop < MAX_CARD_FALL) positions.set(x * stride + y, y + drop);
    }
  }
  return (x: number, y: number) => positions.get(x * stride + y) ?? y;
}
