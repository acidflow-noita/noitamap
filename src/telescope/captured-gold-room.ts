import type { PixelScene } from './telescope-adapter';
import type { TerrainTexture } from './terrain-backgrounds';

export const GOLD_ROOM_KEY = 'general/solid_wall_hidden_cavern';
export const GOLD_ROOM_REPAIR_KEY = 'noitamap/captured-gold-room-v1';

// The 2025-01-25 dynamic base captures seed 78633191's upper gold room in
// each PW. Include the rock edge stamps (up to 20px beyond the material mask).
const CAPTURED_X = -6 * 512 - 30;
const EDGE_REACH = 20;

export function isCapturedGoldRoom(scene: Pick<PixelScene, 'key' | 'x' | 'y'>, worldSize: number): boolean {
  return worldSize === 70 && scene.key === GOLD_ROOM_KEY && scene.y === 0 &&
    Number.isInteger((scene.x - CAPTURED_X) / 35840);
}

/** Repair only when we are actually drawing a replacement room elsewhere.
 * No generated room means no assumption about NG+/Nightmare geometry. */
export function capturedGoldRepairs(scenes: readonly PixelScene[], worldSize: number): PixelScene[] {
  if (worldSize !== 70) return [];
  const repairs = new Map<number, PixelScene>();
  for (const scene of scenes) {
    if (scene.key !== GOLD_ROOM_KEY || ![0, 16 * 512, 17 * 512, 22 * 512].includes(scene.y)) continue;
    const pw = Math.floor((scene.x + 17920) / 35840);
    const x = CAPTURED_X + pw * 35840;
    if (isCapturedGoldRoom(scene, worldSize)) continue;
    repairs.set(pw, {
      ...scene, key: GOLD_ROOM_REPAIR_KEY, name: 'captured_gold_room_repair', variantKey: undefined,
      x: x - EDGE_REACH, y: -EDGE_REACH,
      width: scene.width + EDGE_REACH * 2, height: scene.height + EDGE_REACH * 2,
    });
  }
  return [...repairs.values()];
}

/** Original EDR texels at their captured world phase, restricted to the old
 * room and its edge stamps. Never recolor or resample the surrounding chunk. */
export function capturedGoldRepairPixels(
  raw: { width: number; height: number; imgElement: Uint8Array | Uint8ClampedArray },
  texture: TerrainTexture,
  scene: Pick<PixelScene, 'x' | 'y' | 'width' | 'height'>,
): Uint8ClampedArray {
  const { width, height } = scene;
  if (width !== raw.width + 2 * EDGE_REACH || height !== raw.height + 2 * EDGE_REACH)
    throw new Error('Captured gold room dimensions changed');
  // In padded coordinates a source at (x,y) covers [x,x+40] × [y,y+40].
  // Track the last covered column in this row and the end of the most
  // recent interval in each column. This is the same square dilation as
  // a Chebyshev distance test, including touches at diagonal corners.
  const end = new Uint32Array(width);
  const out = new Uint8ClampedArray(width * height * 4);
  const p = raw.imgElement, { data, width: tw, height: th } = texture;
  const start = ((scene.x % tw) + tw) % tw;
  for (let y = 0; y < height; y++) {
    const row = (((scene.y + y) % th + th) % th) * tw;
    let tx = start, right = -1;
    for (let x = 0; x < width; x++) {
      if (y < raw.height && x < raw.width) {
        const i = (y * raw.width + x) * 4;
        if (p[i + 3] && (p[i] || p[i + 1] || p[i + 2])) right = x + 2 * EDGE_REACH;
      }
      if (x <= right) end[x] = y + 2 * EDGE_REACH + 1;
      if (y < end[x]) {
        const t = (row + tx) * 4, offset = (y * width + x) * 4;
        out[offset] = data[t];
        out[offset + 1] = data[t + 1];
        out[offset + 2] = data[t + 2];
        out[offset + 3] = data[t + 3];
      }
      if (++tx === tw) tx = 0;
    }
  }
  return out;
}
