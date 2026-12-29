import { loadRasterModule, WasmRaster } from '../../portals/suns/runtime/wasm-raster.mjs';
import emissions from '../../telescope/liquid-emission.json';

const source = new Uint32Array(513);
for (let i = 0; i < emissions.length; i += 2) source[1 + emissions[i]] = emissions[i + 1];
let rasterModule: ReturnType<typeof loadRasterModule> | undefined;

// The camera reached the captured pool ~18 frames before the reference shot.
// Approximate that interval without the camera vignette or particles.
// Maximum emitter (63) flooding an entire half-plane reaches 51 cells
// horizontally and 44 vertically after these steps, including sub-cutoff RGB.
const PAD = 52, STEPS = 18, MAX_PIXELS = 32768;

// Worker-owned disposable inputs. Apply accepted edits before deriving sources.
// Returns pairs of cell index and 0xRRGGBB history, before the .008 cutoff.
export async function liquidGlow(cells: Uint16Array, width: number, edits: Uint32Array, cancelled: () => boolean) {
  for (const edit of edits) cells[edit & 0x3fffff] = edit >>> 22;
  const height = cells.length / width;
  let left = width, top = height, right = -1, bottom = -1;
  for (let i = 0; i < cells.length; i++) {
    if (!source[cells[i]]) continue;
    const x = i % width, y = Math.floor(i / width);
    if (x < left) left = x;
    if (x > right) right = x;
    if (y < top) top = y;
    bottom = y;
    if ((right - left + 1 + PAD * 2) * (bottom - top + 1 + PAD * 2) > MAX_PIXELS) return;
  }
  if (right < 0) return;
  const w = right - left + 1 + PAD * 2, h = bottom - top + 1 + PAD * 2;
  // A missing optional raster must not keep an old camera alive or stall
  // an already solved material grid on a slow connection.
  const task = rasterModule ??= loadRasterModule(AbortSignal.timeout(500));
  const wasm = await task;
  if (!wasm && rasterModule === task) rasterModule = undefined;
  if (!wasm || cancelled()) return;
  const until = performance.now() + 32;
  const raster = new WasmRaster(wasm, w, h, { width: 1, height: 1, rgba: new Uint8Array(4) });
  raster.edges.fill(1);
  for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
    const rgb = source[cells[y * width + x]];
    if (!rgb) continue;
    const j = ((y - top + PAD) * w + x - left + PAD) * 4;
    raster.cellSource[j] = rgb >>> 16;
    raster.cellSource[j + 1] = (rgb >>> 8) & 255;
    raster.cellSource[j + 2] = rgb & 255;
  }
  for (let step = 0; step < STEPS; step++) {
    raster.blur();
    raster.accumulate();
    if (performance.now() > until) return; // Never expose a partial history.
  }
  const { history } = raster;
  const out = new Uint32Array(w * h * 2);
  let count = 0;
  for (let j = 0; j < w * h; j++) {
    const r = Math.round(history[j * 3] * 255), g = Math.round(history[j * 3 + 1] * 255);
    const b = Math.round(history[j * 3 + 2] * 255);
    if (Math.max(r, g, b) < 3) continue;
    const x = left - PAD + j % w, y = top - PAD + Math.floor(j / w);
    if (x < 0 || y < 0 || x >= width || y >= height) continue;
    const i = y * width + x;
    if (!cells[i] || cells[i] >= source.length) continue; // Unknown and fixed boundaries.
    out[count++] = i;
    out[count++] = (r << 16) | (g << 8) | b;
  }
  return out.slice(0, count);
}
