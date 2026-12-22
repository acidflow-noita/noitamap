import type { TrapCoverageInput } from './trap-coverage-input';
import { wangDensity, wangLookup } from './lukki-contact';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { engineBiomeForColor, selectComponentForCell } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { resolveCellFull } from 'noita-telescope-full-pixels/engine_resolve/chunk_wobble.js';
import { resolveTopo0Pixel, surfaceNoisePhase, topo0Config } from 'noita-telescope-full-pixels/engine_resolve/topo0_resolve.js';

// Keep the original material identity in the high bits for the edge sampler.
// A trigger and a blank cell have no coverage, even if either inherits the
// neighbouring material's sampling parameters.
const brick = 0x786c42, broken = 0x9e8438, wizard = 0x4c4356, thick = 0x646c58, wood = 0x413f24;
const f = Math.fround;
function code(bytes: Uint8Array, p: number) {
  const rgb = bytes[p] << 16 | bytes[p + 1] << 8 | bytes[p + 2];
  if (rgb === bytes[p] * 0x010101) return bytes[p];
  switch (rgb) {
    case brick: case broken: case wizard: case thick: case wood:
    case 0xebcd00: case 0xff6000: case 0x2f554c: case 0x708040: case 0xaf8040:
    case 0x563e66: case 0xcff7c8: case 0x9b4a3f: case 0x787a55:
      return rgb << 8 | 255;
    case 0x402060: return 75;
    default: return 0;
  }
}

function cell(data: Uint8Array, p: number, width: number) {
  const v = code(data, p);
  if (v) return v;
  const row = width * 3, start = row * 4, end = data.length, x = p % row;
  const a = code(data, p - 3 + (x === 0 ? row : 0)) >>> 8;
  const b = code(data, p + 3 - (x + 3 === row ? row : 0)) >>> 8;
  const c = code(data, p - row + (p - row < start ? end - start : 0)) >>> 8;
  const d = code(data, p + row - (p + row >= end ? end - start : 0)) >>> 8;
  if (b && a === b) return b << 8;
  if (c && (a === c || b === c)) return c << 8;
  if (d && (a === d || b === d || c === d)) return d << 8;
  return (a || b || c || d) << 8;
}

const cov = Float32Array.from({ length: 256 }, (_, i) => {
  const c = f(i * f(1 / 255));
  return f(f(c + c + c) / 3);
});
const smooth = (t: number) => f(f(3 - 2*t) * f(t*t));
const lerp = (a: number, b: number, t: number) => f(f(f(b-a)*t)+a);

/** Both paths read the same source regions, including four-neighbour votes
 * at a region seam and the six-pixel phase shift in the vertical worlds. */
export function trapLattice(input: TrapCoverageInput) {
  const { worldSize: width } = input, pitch = Math.trunc(width * 512 / 10);
  const chunks: { data: Uint8Array; base: number; width: number }[] = [];
  for (const layer of input.layers) {
    const base = (4 - Math.trunc(layer.minY * 512 / 10)) * layer.width - Math.trunc(layer.minX * 512 / 10);
    const region = { data: layer.buffer, width: layer.width, base };
    for (const pair of layer.validChunks) {
      const comma = pair.indexOf(',');
      chunks[+pair.slice(0, comma) + width * +pair.slice(comma + 1)] = region;
    }
  }
  return (i: number, j: number) => {
    const x = (i % pitch + pitch) % pitch, y = (j % 2457 + 2457) % 2457;
    const r = chunks[((x * 10 + 9) >> 9) + width * ((y * 10 + 9) >> 9)];
    return r ? cell(r.data, 3 * (r.base + y * r.width + x), r.width) : 0;
  };
}

/** Query only the local cells used by the next 20px stamp, keeping the
 * absolute pixel phase for warp noise when the lattice wraps. */
export function trapCoverage(input?: TrapCoverageInput, read = input && trapLattice(input)): (x: number, y: number, biome: string) => boolean {
  if (!input || !read) return () => false;
  const sampleCell = read;
  const { worldSize: width } = input;
  const { pixels, seed = 0 } = input;
  const map = { w: width, colorAt: (x: number, y: number) => (pixels?.[x + y * width] ?? 0) & 0xffffff };
  const resolved = { cx: 0, cy: 0, color: 0 };
  const noise = (color: number) => !!engineBiomeForColor(color)?.noiseBiomeEdges;
  let phase: number | undefined;
  const cells = new Int32Array(64), sample = { u: 0, v: 0 };
  let left = Infinity, top = Infinity;
  function get(k: number) {
    const old = cells[k];
    if (old !== -1) return old;
    const i = left + (k & 7), j = top + (k >> 3);
    return cells[k] = sampleCell(i, j);
  }
  function full(k: number) {
    const v = get(k);
    return (v & 128) !== 0 && (v >>> 8) !== 0;
  }
  function empty(k: number) {
    return ((get(k) | get(k-1) | get(k+1)) & 255) === 0;
  }
  return (x, y, biome) => {
    const sx = x + width * 256, sy = y + 7168;
    let color = GENERATOR_CONFIG[biome]?.color;
    if (pixels) {
      const col = ((sx >> 9) % width + width) % width, row = Math.min(47, Math.max(0, sy >> 9));
      const dx = sx & 511, dy = sy & 511;
      color = map.colorAt(col,row);
      if (dx < 42 || dx > 470 || ((dy < 42 || dy > 470) && sy >= 0 && sy < 24576)) {
        resolveCellFull(map, x, y, noise, resolved);
        if (resolved.color !== color || color !== (GENERATOR_CONFIG[biome]?.color & 0xffffff)) {
          const material = engineBiomeForColor(resolved.color);
          if (material?.topo !== 2) {
            if (sy < 0 || sy >= 24576 || !material?.supported) return false;
            const adjacent = engineBiomeForColor(map.colorAt((col+width-1)%width,row));
            const current = engineBiomeForColor(color);
            return resolveTopo0Pixel(material, topo0Config(material), phase ??= surfaceNoisePhase(seed), x, y, {
              worldSeed: seed, subX: dx, leftCfg: adjacent && topo0Config(adjacent), physCfg: current && topo0Config(current),
            }) <= 0;
          }
          color = resolved.color;
        }
      } else if (color !== (GENERATOR_CONFIG[biome]?.color & 0xffffff) && (sy < 0 || sy >= 24576) && engineBiomeForColor(color)?.topo !== 2) return false;
    }
    const a = Math.floor((sx + 5) / 10), b = Math.floor((sy + 5) / 10);
    if (a < left + 2 || a >= left + 6 || b < top + 2 || b >= top + 6) {
      left = a - 3; top = b - 3; cells.fill(-1);
    }
    const pos = a - left + (b - top) * 8, here = get(pos);
    const base = here >>> 8;
    const edge = base === brick || base === wizard || base === broken;
    if (edge) {
      if ((here & 128) !== 0) {
        const dx = sx - a * 10, dy = sy - b * 10;
        const ix = dx < -2 ? -1 : dx >= 2 ? 1 : 0;
        const iy = dy < -3 ? -8 : dy >= 3 ? 8 : 0;
        if ((!ix || full(pos+ix)) && (!iy || full(pos+iy)) && (!(ix && iy) || full(pos+ix+iy))) return false;
      }
    } else if (here === 0 && empty(pos) && empty(pos - 8) && empty(pos + 8)) return true;
    const scale = edge ? f(.33) : base === thick ? f(.27) : base === wood ? f(.01) :
      base === 0x9b4a3f || base === 0x787a55 ? 0 : 1;
    wangLookup(sx, sy, scale, sample);
    const { u, v } = sample;
    const i = Math.floor(u + .5), j = Math.floor(v + .5);
    const k = i - left + (j - top) * 8;
    const nearest = get(k);
    if (edge || base === thick) {
      if ((nearest & 255) < 128) {
        const tx = u + .5 - i, ty = v + .5 - j;
        const dx = tx >= ty ? 1 : -1, dy = 1 - tx >= ty ? -1 : 1;
        if (edge) {
          const matches = (h: number) => (get(h) & 128) !== 0 && get(h) >>> 8 === nearest >>> 8;
          if (!(matches(k + dx) && matches(k - dx * 8) || matches(k + dy) && matches(k + dy * 8))) return true;
        } else {
          const step = 1 - tx <= ty ? (tx >= ty ? 1 : 8) : (tx >= ty ? -8 : -1);
          const h = tx >= .5 ? 1 : -1, t = ty >= .5 ? 8 : -8;
          if ((get(k + step) & 255) < 128 &&
              ((get(k + h + t) & 255) < 128 || ((get(k + h) | get(k + t)) & 128) === 0)) return true;
        }
      }
      return !(nearest >>> 8) && selectComponentForCell(engineBiomeForColor(color), x, y, wangDensity(x, y, 1)) <= 0;
    }
    const l = Math.floor(u), m = Math.floor(v);
    const p = l - left + (m - top) * 8;
    const fx = smooth(f(u - l)), fy = smooth(f(v - m));
    const c = lerp(lerp(cov[get(p) & 255], cov[get(p+1) & 255], fx),
      lerp(cov[get(p+8) & 255], cov[get(p+9) & 255], fx), fy);
    if (c < (base === wood ? .25 : .5)) return true;
    return !(nearest >>> 8) && selectComponentForCell(engineBiomeForColor(color), x, y, wangDensity(x, y, c)) <= 0;
  };
}
