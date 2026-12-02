import { surfaceColumns, surfaceViews } from './mountain-panorama.ts';
import type { SkyCamera, SkyRect } from './parallax';

type Grade = [red: number, green: number, blue: number, grayscale: number];
export interface SkyGradeIndex { width: number; height: number; offsetY: number; targets: Grade[] }

const neutral: Grade = [1, 1, 1, 0];
const chunk = 512;
// DESIGN_PLAYER_START_POS_X/Y in data/magic_numbers.xml.
const startCamera = { x: 227, y: -85 };

export function createSkyGrading({ width, height, offsetY, targets }: SkyGradeIndex,
  encoded: Uint8Array, snowy: boolean, frame: number) {
  if (encoded.length !== width * height) throw new Error('Invalid sky biome map');
  // 0x6f21d0 approaches each target independently by 0.015 / 60 per render.
  const maxChange = frame * (0.015 / 60);
  const grades = targets.map(target => neutral.map((start, i) => start +
    Math.sign(target[i] - start) * Math.min(Math.abs(target[i] - start), maxChange)) as Grade);

  function cameraGrade({ x, y }: SkyCamera) {
    const cell = Math.floor(x / chunk) + Math.floor(width / 2);
    const column = ((cell % width) + width) % width;
    const row = Math.min(height - 1, Math.max(0, Math.floor(y / chunk) + offsetY));
    const byte = encoded[row * width + column];
    return snowy ? byte >> 4 : byte & 15;
  }

  // The game applies the camera's biome grade to the whole frame. Blend the
  // registered surface views in world space, including the player's start.
  const startingGrade = cameraGrade(startCamera);
  const views = [surfaceViews[0], surfaceViews[1], startCamera, surfaceViews[2]];
  return (rgba: Uint8ClampedArray, camera?: SkyCamera, rect?: SkyRect) => {
    if (!camera && rect && rect.y + rect.height * rect.step > -1024) {
      const { x, y, width: pixels, height: rows, step } = rect;
      const columns = new Float32Array(pixels * 4);
      const base = grades[startingGrade];
      for (const { first, end, view } of surfaceColumns(x, step, pixels, views, width * chunk).spans) {
        const left = grades[cameraGrade(view.left)], right = grades[cameraGrade(view.right)];
        for (let col = first; col < end; col++) {
          const t = Math.max(0, (x + (col + 0.5) * step - view.gapStart) / (view.gapEnd - view.gapStart));
          const blend = t * t * (3 - 2 * t);
          for (let c = 0; c < 4; c++) columns[col * 4 + c] = left[c] + (right[c] - left[c]) * blend - base[c];
        }
      }
      for (let row = 0; row < rows; row++) {
        const weight = Math.min(1, Math.max(0, (y + (row + 0.5) * step + 1024) / 512));
        if (!weight && !startingGrade) continue;
        for (let col = 0; col < pixels; col++) {
          const c = col * 4, i = row * pixels * 4 + c;
          if (!rgba[i + 3]) continue;
          const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
          const mean = (r + g + b) * 0.3333;
          const gray = base[3] + weight * columns[c + 3];
          rgba[i] = (r + (mean - r) * gray) * (base[0] + weight * columns[c]);
          rgba[i + 1] = (g + (mean - g) * gray) * (base[1] + weight * columns[c + 1]);
          rgba[i + 2] = (b + (mean - b) * gray) * (base[2] + weight * columns[c + 2]);
        }
      }
      return;
    }
    const id = camera ? cameraGrade(camera) : startingGrade;
    if (!id) return;
    const [red, green, blue, grayscale] = grades[id];
    for (let i = 0; i < rgba.length; i += 4) {
      if (!rgba[i + 3]) continue;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const mean = (r + g + b) * 0.3333; // post_final.frag, after fog
      rgba[i] = (r + (mean - r) * grayscale) * red;
      rgba[i + 1] = (g + (mean - g) * grayscale) * green;
      rgba[i + 2] = (b + (mean - b) * grayscale) * blue;
    }
  };
}
