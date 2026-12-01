import type { SkyCamera, SkyRect } from './parallax';

type Grade = [red: number, green: number, blue: number, grayscale: number];
export interface SkyGradeIndex { width: number; height: number; offsetY: number; targets: Grade[] }

const neutral: Grade = [1, 1, 1, 0];
const chunk = 512;
// Stock 1280 × 720 render at 427 virtual pixels across.
const viewWidth = 427, viewHeight = 720 * viewWidth / 1280;

function tint(rgba: Uint8ClampedArray, i: number, grade: Grade) {
  const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
  const mean = (r + g + b) * 0.3333; // post_final.frag, after fog
  rgba[i] = (r + (mean - r) * grade[3]) * grade[0];
  rgba[i + 1] = (g + (mean - g) * grade[3]) * grade[1];
  rgba[i + 2] = (b + (mean - b) * grade[3]) * grade[2];
}

// The area of a stock camera footprint on the far side of the cell boundary.
// Each dimension of that footprint is narrower than one biome cell.
function nextWeight(position: number, span: number, cell: number) {
  return Math.max(0, (position + span / 2 - (cell + 1) * chunk) / span);
}

export function createSkyGrading({ width, height, offsetY, targets }: SkyGradeIndex,
  encoded: Uint8Array, snowy: boolean, frame: number) {
  if (encoded.length !== width * height) throw new Error('Invalid sky biome map');
  // 0x6f21d0 approaches each target independently by 0.015 / 60 per render.
  const maxChange = frame * (0.015 / 60);
  const grades = targets.map(target => neutral.map((start, i) => start +
    Math.sign(target[i] - start) * Math.min(Math.abs(target[i] - start), maxChange)) as Grade);
  // Padded neutral rows are the boundary of the authored atlas. The game
  // instead clamps a real camera outside this range to the first/last row.
  const cells = new Uint8Array((height + 2) * width);
  cells.set(encoded.map(byte => snowy ? byte >> 4 : byte & 15), width);
  function column(cell: number) {
    const wrapped = (cell + Math.floor(width / 2)) % width;
    return wrapped < 0 ? wrapped + width : wrapped;
  }
  function row(cell: number) {
    return Math.min(height + 1, Math.max(0, cell + offsetY + 1)) * width;
  }
  function tintAll(rgba: Uint8ClampedArray, id: number) {
    if (!id) return;
    const grade = grades[id];
    for (let i = 0; i < rgba.length; i += 4) if (rgba[i + 3]) tint(rgba, i, grade);
  }
  function uniformGrade(rect: SkyRect) {
    const x = Math.floor((rect.x + rect.step / 2 - viewWidth / 2) / chunk);
    const right = Math.floor((rect.x + (rect.width - 0.5) * rect.step + viewWidth / 2) / chunk);
    const end = x + Math.min(width, right - x + 1);
    const top = row(Math.floor((rect.y + rect.step / 2 - viewHeight / 2) / chunk));
    const bottom = row(Math.floor((rect.y + (rect.height - 0.5) * rect.step + viewHeight / 2) / chunk));
    const id = cells[top + column(x)];
    for (let y = top; y <= bottom; y += width) {
      for (let cell = x; cell < end; cell++) if (cells[y + column(cell)] !== id) return undefined;
    }
    return id;
  }
  return (rect: SkyRect, rgba: Uint8ClampedArray, camera?: SkyCamera) => {
    if (camera) {
      const y = Math.max(width, Math.min(height * width, row(Math.floor(camera.y / chunk))));
      return tintAll(rgba, cells[y + column(Math.floor(camera.x / chunk))]);
    }
    // A gameplay camera has one grade for the entire frame. On the fixed
    // map, average its possible grade inputs over the footprint centered at
    // each world pixel. All tiles and zoom levels use the same spatial field.
    const top = -offsetY * chunk, bottom = top + height * chunk;
    if (rect.y + rect.height * rect.step <= top - viewHeight / 2 || rect.y >= bottom + viewHeight / 2) return;
    const uniform = uniformGrade(rect);
    if (uniform !== undefined) return tintAll(rgba, uniform);
    const left = new Uint16Array(rect.width), right = new Uint16Array(rect.width);
    const weightX = new Float64Array(rect.width);
    for (let x = 0; x < rect.width; x++) {
      const wx = rect.x + (x + 0.5) * rect.step;
      const cell = Math.floor((wx - viewWidth / 2) / chunk);
      const weight = nextWeight(wx, viewWidth, cell);
      left[x] = column(cell);
      right[x] = weight ? column(cell + 1) : left[x];
      weightX[x] = weight;
    }
    const mixed: Grade = [...neutral];
    for (let y = 0; y < rect.height; y++) {
      const wy = rect.y + (y + 0.5) * rect.step;
      const cell = Math.floor((wy - viewHeight / 2) / chunk);
      const from = row(cell), fy = nextWeight(wy, viewHeight, cell);
      const to = fy ? row(cell + 1) : from;
      for (let x = 0; x < rect.width; x++) {
        const i = 4 * (y * rect.width + x);
        if (!rgba[i + 3]) continue;
        const l = left[x], r = right[x], a = cells[from + l], b = cells[from + r];
        const c = cells[to + l], d = cells[to + r];
        if (a === b && a === c && a === d) {
          if (a) tint(rgba, i, grades[a]);
          continue;
        }
        const fx = weightX[x];
        for (let ch = 0; ch < 4; ch++) {
          const upper = grades[a][ch] + fx * (grades[b][ch] - grades[a][ch]);
          const lower = grades[c][ch] + fx * (grades[d][ch] - grades[c][ch]);
          mixed[ch] = upper + fy * (lower - upper);
        }
        tint(rgba, i, mixed);
      }
    }
  };
}
