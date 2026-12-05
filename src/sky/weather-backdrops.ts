import data from './weather-backdrops.json';
import entrance from './weather-entrance-air.json';
import type { MatteRect } from './matte';
import type { RainTerrain } from './weather-particles';

type Rectangle = [number, number, number, number];
type Template = [number, number, number, Rectangle[]];
const scenes = new Map<number, Template[]>();
for (const scene of data as Template[]) {
  const group = scenes.get(scene[0]) ?? [];
  group.push(scene);
  scenes.set(scene[0], group);
}

/** The capture includes artwork that Noita draws behind empty material cells.
 * Remove only the footprint of that artwork from the capture collision mask.
 * Generated terrain still has the final say when a cell is occupied. */
export function weatherCaptureAir(alpha: Uint8Array | null, r: MatteRect, map: RainTerrain) {
  const { x, y, width, height, step } = r;
  const right = x + width * step,
    bottom = y + height * step;
  function reveal(worldX: number, worldY: number, runs: number[][]) {
    for (const [sx, sy, w, h] of runs) {
      const left = worldX + sx - x,
        top = worldY + sy - y;
      const end = Math.min(width * step, left + w),
        base = Math.min(height * step, top + h);
      if (end <= Math.max(0, left) || base <= Math.max(0, top)) continue;
      alpha ??= new Uint8Array(width * height);
      for (let row = Math.max(0, Math.floor(top / step)); row < Math.ceil(base / step); row++) {
        if (step === 1) {
          alpha.fill(255, row * width + Math.max(0, left), row * width + end);
          continue;
        }
        const coveredY = Math.min(base, (row + 1) * step) - Math.max(top, row * step);
        for (let u = Math.max(0, Math.floor(left / step)); u < Math.ceil(end / step); u++) {
          const coveredX = Math.min(end, (u + 1) * step) - Math.max(left, u * step);
          const i = row * width + u;
          alpha[i] = Math.min(255, alpha[i] + Math.round((255 * coveredX * coveredY) / (step * step)));
        }
      }
    }
  }
  const minRow = Math.max(-14, Math.floor(y / 512) - 1);
  const endRow = Math.min(map.pixels.length / map.width - 14, Math.ceil(bottom / 512) + 1);
  for (let cy = minRow; cy < endRow; cy++) {
    // Mountain stamps can extend into a neighboring biome cell.
    for (let cx = Math.floor(x / 512) - 1; cx <= Math.ceil(right / 512); cx++) {
      const col = (((cx + map.width / 2) % map.width) + map.width) % map.width;
      const biome = map.pixels[(cy + 14) * map.width + col] & 0xffffff;
      const templates = scenes.get(biome);
      if (!templates) continue;
      for (const [, dx, dy, runs] of templates) reveal(cx * 512 + dx, cy * 512 + dy, runs);
      // The floating altar shares columns with the tutorial tablets far
      // below it. Use the verified capture pixels underneath that overhang.
      if (cy !== -1 || cx % map.width !== 0 || !map.capture || biome !== 0x208080) continue;
      const shapes = entrance.modes[map.capture];
      const pw = cx / map.width;
      if (shapes[0] !== map.width || pw < -1 || pw > 1) continue;
      reveal(cx * 512, -512, entrance.common);
      reveal(cx * 512, -512, entrance.extra[shapes[pw + 2]]);
    }
  }
  return alpha;
}
