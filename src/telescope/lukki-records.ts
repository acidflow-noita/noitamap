import type { MarkerItem } from './marker-projection';
import { directions, extensions } from './lukki-shape.js';

// Thirteen bytes per creature. Match by world, pixel and species so a
// missing group or a reordered inventory cannot assign a neighbour's legs.
export const lukkiKeys = ['lukki', 'lukki_longleg', 'lukki_dark', 'lukki_tiny', 'lukki_creepy', 'lukki_creepy_long']
  .map(name => 'enemy:' + name);
const stride = 13;

export function saveLukkiPoses(items: Pick<MarkerItem, 'spriteKey' | 'pw' | 'osdX' | 'osdY'>[], worldSize: number) {
  const output: Record<number, string> = {};
  for (const { spriteKey, pw, osdX, osdY } of items) {
    if (!Array.isArray(spriteKey) || !spriteKey.at(-1)?.endsWith('/body')) continue;
    const species = lukkiKeys.indexOf(spriteKey[0]);
    if (species < 0) continue;
    const x = Math.round(osdX) - pw * worldSize * 512, y = Math.round(osdY);
    const bytes = new Uint8Array(stride);
    const record = new DataView(bytes.buffer);
    record.setInt16(0, x, true);
    record.setInt16(2, y, true);
    bytes[4] = species;
    for (let i = 1; i < spriteKey.length - 1; i++) bytes[4 + i] = +spriteKey[i].slice(spriteKey[0].length + 1);
    output[pw] = (output[pw] ?? '') + String.fromCharCode(...bytes);
  }
  for (const pw of Object.keys(output)) output[+pw] = btoa(output[+pw]);
  return output;
}

export function readLukkiPoses(saved: Record<number, string>, worldSize: number) {
  const records = new Map<number, Uint8Array>();
  for (const [world, encoded] of Object.entries(saved)) {
    if (typeof encoded !== 'string' || encoded.length > 1_000_000) continue;
    let raw: string;
    try { raw = atob(encoded); } catch { continue; }
    if (raw.length % stride) continue;
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < bytes.length; i += stride) {
      const x = view.getInt16(i, true) + Number(world) * worldSize * 512;
      const y = view.getInt16(i + 2, true);
      records.set(x * 65536 + y, bytes.subarray(i + 4, i + stride));
    }
  }
  return ({ x, y, key, count }: { x: number; y: number; key: string; count: number }) => {
    const row = records.get(x * 65536 + y);
    if (!row || lukkiKeys[row[0]] !== key) return;
    for (let i = 1; i <= count; i++) if (row[i] >= directions * extensions.length) return;
    return row.subarray(1, count + 1);
  };
}
