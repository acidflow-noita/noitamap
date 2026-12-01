import type { SkyCamera } from './parallax';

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

  // Noita grades the entire frame from the player's biome. A fixed panorama
  // shares the new game's starting grade at every tile and zoom level.
  const startingGrade = cameraGrade(startCamera);
  return (rgba: Uint8ClampedArray, camera?: SkyCamera) => {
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
