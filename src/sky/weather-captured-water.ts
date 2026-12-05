import data from './weather-captured-water.json';
import type { MatteRect } from './matte';
import type { RainTerrain } from './weather-particles';

export const weatherWaterId = data.water;
type Tiles = Record<string, string>;
type Capture = { width: number; rows: number[]; entrance: Record<string, Tiles> };
const captures: Record<string, Capture> = data.captures;
const decoded = new Map<string, Uint8Array>();

/** One bit per verified native water pixel. Identical Holy Mountain sections
 * in different worlds share the same 512-byte bitset. */
export function capturedWaterTile(map: RainTerrain, x: number, y: number): Uint8Array | undefined {
  const capture = map.capture && captures[map.capture];
  if (!capture || capture.width !== map.width || y < 0) return;
  const cx = Math.floor(x / 512), cy = Math.floor(y / 512);
  const pw = Math.floor((cx + map.width / 2) / map.width), column = cx - pw * map.width;
  if (pw < -1 || pw > 1 || column < -2 || column > -1) return;
  const biome = map.pixels[(cy + 14) * map.width + map.width / 2 + column] & 0xffffff;
  let tiles: Tiles | undefined;
  if (cy === 0 && column === -1 && biome === 0x608080) tiles = capture.entrance[pw];
  else if (capture.rows.includes(cy)) {
    if (column === -1 && biome === 0x93cb4c) tiles = data.holy.altar;
    if (column === -2 && biome === 0x93cb4d) tiles = data.holy.altar_left;
  }
  const code = tiles?.[((Math.floor(y) & 511) >> 6) * 8 + ((Math.floor(x) & 511) >> 6)];
  if (!code) return;
  let bits = decoded.get(code);
  if (bits) return bits;
  const runs = atob(code);
  bits = new Uint8Array(512);
  for (let i = 0; i < runs.length; i += 3) {
    const start = runs.charCodeAt(i) | (runs.charCodeAt(i + 1) << 8);
    const end = start + runs.charCodeAt(i + 2);
    for (let at = start; at < end; at++) bits[at >> 3] |= 1 << (at & 7);
  }
  decoded.set(code, bits);
  return bits;
}

export function capturedWaterSample(bits: Uint8Array, cell: number): boolean {
  return !!(bits[cell >> 3] & (1 << (cell & 7)));
}

/** Only add a coordinate lookup to a coarse roof if it contains a known pond. */
export function capturedWaterIn(map: RainTerrain, rect: MatteRect) {
  const capture = map.capture && captures[map.capture];
  if (!capture || capture.width !== map.width) return;
  const right = rect.x + rect.width * rect.step, bottom = rect.y + rect.height * rect.step;
  const nearEntrance = rect.x < 0 && right > -512 && rect.y < 512 && bottom > 0;
  const nearTemple = capture.rows.some(cy => rect.y < (cy + 1) * 512 && bottom > cy * 512) &&
    [-1, 0, 1].some(pw => rect.x < pw * map.width * 512 && right > (pw * map.width - 2) * 512);
  if (!nearEntrance && !nearTemple) return;
  return (x: number, y: number) => {
    const bits = capturedWaterTile(map, x, y);
    const cell = (Math.floor(y) & 63) * 64 + (Math.floor(x) & 63);
    return bits && capturedWaterSample(bits, cell) ? true : undefined;
  };
}
