/**
 * Adapted from noita-telescope-vm/js/engine_resolve/topo2_resolve.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { carveSimplex2D, perlin2D, valueNoisePerlinPerm2D } from './material-noise';

const F = Math.fround;
export const K = {
  worldOffX: 17920, worldOffY: 7168, half_d: .5, one_d: 1, tenth_d: .1,
  // The warp factors are doubles, while f2 is a float widened to double.
  warpCx: .13715, warpCy: .13717, f2: F(1 / 9),
  a_mul: F(.45), a_add: F(.1), y_mul: F(.33), y_add: F(.111),
  one_f: 1, half_f: .5, two_f: 2, three_f: 3,
  dens_x: .035, dens_y: .07, dens_warp: 15.5,
  dens_scale: F(.0489275), dens_k1: F(5.35), dens_k2: F(.95),
};

export function setTopo2WorldOffX(px: number) { K.worldOffX = px; }

type Coord = [number, number];
type Grid = { cval(x: number, y: number): number; mval(x: number, y: number): number };
type Params = { scale: number; threshold: number; type: number };
export const DEFAULT_PARAMS: Params = { scale: 1, threshold: .5, type: 0 };

function wrap(index: number, size: number) {
  if (index >= 0) return index < size ? index : index % size;
  const n = index % size;
  return n < 0 ? n + size : 0;
}
export class CoverGrid implements Grid {
  w: number;
  h: number;
  cov: Float32Array;
  mat: Uint16Array;

  constructor(w: number, h: number, cov: Float32Array, mat: Uint16Array) {
    this.w = w;
    this.h = h;
    this.cov = cov;
    this.mat = mat;
  }
  cval(x: number, y: number) {
    return this.w <= 0 || this.h <= 0 ? 0 :
      this.cov[wrap(y, this.h) * this.w + wrap(x, this.w)];
  }
  mval(x: number, y: number) {
    return this.w <= 0 || this.h <= 0 ? 0 :
      this.mat[wrap(y, this.h) * this.w + wrap(x, this.w)] & 0xffff;
  }
}

export function lookupCoord(scale: number, x: number, y: number): Coord {
  scale = F(scale);
  const X = K.worldOffX + x, Y = K.worldOffY + y;
  const gx = F((X + .5) * K.tenth_d), gy = F((Y + .5) * K.tenth_d);
  if (!(scale > 0)) return [gx, gy];
  const ix = Math.floor(gx) | 0, iy = Math.floor(gy) | 0;
  const warp = carveSimplex2D(F(X * K.warpCx), F(Y * K.warpCy));
  const weight = F(F(warp * K.a_mul) + K.a_add);
  const u = F(X * K.f2), v = F(Y * K.f2);
  const ax = F(weight * scale);
  const ay = F(F(F(F(1 - weight) * K.y_mul) + K.y_add) * scale);
  // Keep the original fractional cell phase before adding the large integer.
  const cx = F(F(F(valueNoisePerlinPerm2D(u, v) * ax) + F(gx - ix)) + ix);
  const cy = F(iy + F(F(perlin2D(v, u) * ay) + F(gy - iy)));
  return [cx, cy];
}

const smooth = (value: number) => F(F(3 - F(value * 2)) * F(value * value));
const blend = (a: number, b: number, t: number) => F(F(F(b - a) * t) + a);

export function sampleBilinearSmooth(g: Grid, sx: number, sy: number) {
  const x = Math.floor(sx), y = Math.floor(sy);
  const u = smooth(F(sx - x)), v = smooth(F(sy - y));
  const upper = g.cval(x, y + 1);
  const bottom = blend(g.cval(x, y), g.cval(x + 1, y), u);
  const top = blend(upper, g.cval(x + 1, y + 1), u);
  return blend(bottom, top, v);
}

export function sampleCoverageEdge(g: Grid, sx: number, sy: number) {
  const px = sx + .5, py = sy + .5, x = Math.floor(px), y = Math.floor(py);
  if (g.cval(x, y) > .5) return 1;
  const u = F(px - x), v = F(py - y);
  const side = u >= v, upper = F(1 - u) <= v;
  const nearest = side === upper ? g.cval(x + (side ? 1 : -1), y) : g.cval(x, y + (upper ? 1 : -1));
  if (nearest >= .5) return 1;
  const ax = x + (u >= .5 ? 1 : -1), ay = y + (v >= .5 ? 1 : -1);
  if (g.cval(ax, ay) < .5) return 0;
  return g.cval(ax, y) >= .5 || g.cval(x, ay) >= .5 ? 1 : 0;
}

function joins(g: Grid, x: number, y: number, u: number, v: number, target: number) {
  return g.cval(u, y) >= .5 && g.cval(x, v) >= .5 && g.mval(u, y) === target && g.mval(x, v) === target;
}
export function sampleMaterialEdge(g: Grid, sx: number, sy: number) {
  const px = sx + .5, py = sy + .5, x = Math.floor(px), y = Math.floor(py);
  if (g.cval(x, y) > .5) return 1;
  // This path retains fractional coordinates in double precision.
  const u = px - x, v = py - y, id = g.mval(x, y);
  const side = u >= v ? 1 : -1;
  if (joins(g, x, y, x + side, y - side, id)) return 1;
  const d = 1 - u >= v ? -1 : 1;
  return joins(g, x, y, x + d, y + d, id) ? 1 : 0;
}
export function sampleByType(g: Grid, type: number, x: number, y: number) {
  if (type === 1) return sampleCoverageEdge(g, x, y);
  if (type === 2) return sampleMaterialEdge(g, x, y);
  return sampleBilinearSmooth(g, x, y);
}
export function wangLookup(g: Pick<Grid, 'mval'>, sx: number, sy: number) {
  let x = Math.floor(sx), y = Math.floor(sy);
  // Smoothstep retains the half-cell cut. Its distance from .5 is
  // |u-.5| * (1 + 2*u*(1-u)), larger than the accumulated float32
  // error outside a few ULPs. Check every nearby float in the parity test.
  if (!(F(sx - x) < .5)) x++;
  if (!(F(sy - y) < .5)) y++;
  return (g.mval(x, y) & 0xffff) - 1;
}

export function computeMaterialNoiseDensity(x: number, y: number, coverage: number) {
  const cov = F(coverage);
  const noise = valueNoisePerlinPerm2D(F(x * K.dens_x), F(y * K.dens_y));
  const warp = F(noise * K.dens_warp);
  const a = F(F(F(x) + warp) * K.dens_scale), b = F(F(F(y) + warp) * K.dens_scale);
  const t = F(F(cov - .5) * .5), m = F(F(F(t * t) * K.dens_k1) * K.dens_k2);
  const result = F(F(carveSimplex2D(a, b) * m) + cov);
  return result < .5 ? .5 : result;
}

/** A material field owns one transient hit. Standalone callers keep their
 * own snapshots, including the original and warped lookup coordinates. */
export function newWangHit() {
  return {
    coord0: [0, 0] as Coord, idx0: 0, params: DEFAULT_PARAMS,
    coord: [0, 0] as Coord, cov: 0, status: 0, mat: 0, density: 0,
  };
}
export function resolvePixel(g: Grid, x: number, y: number, getParams: (id: number) => Params | undefined,
  previous?: ReturnType<typeof newWangHit>) {
  const coord0: Coord = [F((K.worldOffX + x + .5) * K.tenth_d), F((K.worldOffY + y + .5) * K.tenth_d)];
  const idx0 = wangLookup(g, coord0[0], coord0[1]);
  const params = idx0 >= 1 ? getParams(idx0) ?? DEFAULT_PARAMS : DEFAULT_PARAMS;
  const coord = lookupCoord(params.scale, x, y);
  const cov = sampleByType(g, params.type, coord[0], coord[1]);
  let mat = 0, status = 1, density = 0;
  if (!(cov < F(params.threshold))) {
    const id = wangLookup(g, coord[0], coord[1]);
    if (id >= 1) {
      mat = id;
      status = 2;
    } else {
      density = computeMaterialNoiseDensity(x, y, cov);
      status = 3;
    }
  }
  if (!previous) return { coord0, idx0, params, coord, cov, status, mat, density };
  previous.coord0 = coord0;
  previous.idx0 = idx0;
  previous.params = params;
  previous.coord = coord;
  previous.cov = cov;
  previous.status = status;
  previous.mat = mat;
  previous.density = density;
  return previous;
}
