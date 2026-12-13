import { worldKernel, type WorldKernel } from './world-kernel';

type Layer = { buffer: Uint8Array; width: number; mapH: number };
type Materials = ReadonlyMap<number, number>;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const used = new WeakSet<WorldKernel>();
const installed = new WeakMap<WorldKernel, Materials>();
function installTable(wasm: WorldKernel, colors: Materials) {
  if (installed.get(wasm) === colors) return true;
  if (!colors.size || colors.size > 1024) return false;
  const ptr = wasm.input_ptr(colors.size * 8);
  if (!ptr || ptr % 4) return false;
  const table = new Uint32Array(wasm.memory.buffer, ptr, colors.size * 2);
  let cursor = 0;
  for (const [color, material] of colors) {
    if ((color >>> 0) !== color || color > 0xffffff || (material >>> 0) !== material || material >= 65534)
      return false;
    table[cursor++] = color;
    table[cursor++] = material;
  }
  if (!wasm.material_table()) return false;
  installed.set(wasm, colors);
  return true;
}

/** Borrow one contiguous material region while copying its claimed rows into
 * the world grid. The caller must consume both views synchronously. */
export function materialRegion(layer: Layer, colors: Materials, spawns: ReadonlySet<number>,
  kernel = worldKernel()) {
  const { width, mapH, buffer } = layer;
  if (!littleEndian || !kernel || !Number.isInteger(width) || !Number.isInteger(mapH) || width <= 0 || width > 4096 ||
      mapH <= 0 || mapH > 4096 || !spawns || spawns.size > 1024 || !(buffer instanceof Uint8Array) ||
      buffer.length < (mapH + 4) * width * 3) return;
  const wasm = kernel;
  const cells = width * mapH;
  try {
    if (!installTable(wasm, colors)) return;
    const first = wasm.input_ptr(4 * spawns.size + 3 * cells);
    if (!first || first % 4) return;
    const input = new Uint32Array(wasm.memory.buffer, first, spawns.size);
    let at = 0;
    for (const color of spawns) {
      if ((color >>> 0) !== color || color > 0xffffff) return;
      input[at++] = color;
    }
    const start = 4 * width * 3;
    new Uint8Array(wasm.memory.buffer, first + input.byteLength, 3 * cells).set(buffer.subarray(start, start + 3 * cells));
    if (!wasm.material_region(width, mapH, spawns.size)) return;
    const offset = wasm.output_ptr();
    if (!offset || offset % 4 || wasm.output_len() !== Math.ceil(cells * 6 / 4) * 4) return;
    // A call may grow memory. Always take fresh views of the new buffer.
    const memory = wasm.memory.buffer;
    if (!used.has(wasm)) {
      used.add(wasm);
      performance.mark?.('noitamap.worldgen.material');
    }
    return { width, mapH, cov: new Float32Array(memory, offset, cells),
      mat: new Uint16Array(memory, offset + cells * 4, cells) };
  } catch {
    // A refused allocation or a detached input leaves the caller's RGB data untouched.
    return;
  }
}

type Planes = { cov: Float32Array; mat: Uint16Array; width: number; mapH: number };

/** Each 512px chunk covers 51 or 52 samples. Clip once per rectangle so
 * overlapping regions retain their original order and exact edge pixels. */
export function copyMaterialChunk(region: Planes, cov: Float32Array, mat: Uint16Array,
  width: number, height: number, ox: number, oy: number, x0: number, y0: number, x1: number, y1: number) {
  const left = Math.max(ox, x0), right = Math.min(x1, width, ox + region.width);
  const top = Math.max(oy, y0), bottom = Math.min(y1, height, oy + region.mapH);
  if (!(left < right && top < bottom)) return false;
  const pixels = right - left;
  for (let y = top; y < bottom; y++) {
    const src = (y - oy) * region.width + left - ox, dst = y * width + left;
    for (let x = 0; x < pixels; x++) {
      cov[dst + x] = region.cov[src + x];
      mat[dst + x] = region.mat[src + x];
    }
  }
  return true;
}
