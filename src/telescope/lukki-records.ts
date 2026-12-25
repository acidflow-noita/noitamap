import type { MarkerItem } from './marker-projection';
import { directions, extensions } from './lukki-shape.js';
import repairedWalls from './legacy-lukki-walls.json';

/** Older Daily tiles have their own pixel repairs. The last record for an
 * anchor wins, so replace just those hit shapes on the matching publication.
 * A cached snapshot may already contain the repair. */
export function restoreWallPoses(encoded: string, renderId: string | undefined, pw: number) {
  if (!renderId || !Object.hasOwn(repairedWalls, renderId) || encoded.length > 1_000_000) return encoded;
  const patches: Record<number, string> = repairedWalls[renderId as keyof typeof repairedWalls];
  if (!patches[pw]) return encoded;
  let raw: string;
  try { raw = atob(encoded); } catch { return encoded; }
  const delta = atob(patches[pw]);
  return raw.endsWith(delta) ? encoded : btoa(raw + delta);
}

// The two high bits identify signed foot offsets and clipped rectangles.
// Old bakes have neither or only rectangles. Match by world, pixel and species so a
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
    const cuts = spriteKey.visibleRects;
    const shifts = spriteKey.legOffsets;
    bytes[4] = species | (cuts ? 128 : 0) | (shifts ? 64 : 0);
    for (let i = 1; i < spriteKey.length - 1; i++) bytes[4 + i] = +spriteKey[i].slice(spriteKey[0].length + 1);
    output[pw] = (output[pw] ?? '') + String.fromCharCode(...bytes);
    if (shifts) {
      const block = new Uint8Array(16);
      block.set(shifts);
      output[pw] += String.fromCharCode(...block);
    }
    if (cuts) {
      if (cuts.length > 65535 || cuts.length % 5) throw new Error('Invalid Lukki clip length');
      output[pw] += String.fromCharCode(cuts.length & 255, cuts.length >> 8, ...cuts);
    }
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
    const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
    const view = new DataView(bytes.buffer);
    for (let i = 0; i + stride <= bytes.length;) {
      const x = view.getInt16(i, true) + Number(world) * worldSize * 512;
      const y = view.getInt16(i + 2, true);
      const start = i + 4;
      i += stride;
      if (bytes[start] & 64) {
        i += 16;
        if (i > bytes.length) break;
      }
      if (bytes[start] & 128) {
        if (i + 2 > bytes.length) break;
        const size = view.getUint16(i, true);
        if (size % 5 || i + 2 + size > bytes.length) break;
        i += 2 + size;
      }
      records.set(x * 65536 + y, bytes.subarray(start, i));
    }
  }
  return ({ x, y, key, count }: { x: number; y: number; key: string; count: number }) => {
    const row = records.get(x * 65536 + y);
    if (!row || lukkiKeys[row[0] & 63] !== key) return;
    for (let i = 1; i <= count; i++) if (row[i] >= directions * extensions.length) return;
    // A row starts at the flags byte followed by eight IDs and, if
    // present, sixteen offset bytes. The clip length takes two bytes.
    const clipStart = 9 + (row[0] & 64 ? 16 : 0) + 2;
    const cuts = row[0] & 128 ? row.subarray(clipStart) : undefined;
    const out = new Uint8Array(24 + (cuts?.length ?? 0));
    out.set(row.subarray(1, count + 1));
    if (row[0] & 64) out.set(row.subarray(9, 25), 8);
    if (cuts) {
      for (let i = 0; i < cuts.length; i += 5) if (!cuts[i] || cuts[i] > count + 1) return;
      out.set(cuts, 24);
    }
    return out;
  };
}
