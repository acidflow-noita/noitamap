import Flatbush from "flatbush";
import liquidPalette from './scene-liquid-palette.json';
import type { MaterialTables, TerrainSamples } from './compiled-material-grid';
import { writeRGBA } from "./terrain-scenes";

export { liquidMaterialIds } from "../liquids/materials";

// The scene palette already contains every liquid ID, including opaque
// liquids. Verify it against the game archive when preparing the build.
let liquids: Promise<Set<number>> | undefined;
export function loadLiquidMaterialIds(): Promise<Set<number>> {
  return liquids ??= Promise.resolve(new Set(liquidPalette.ids));
}
export interface LiquidSurface {
  left: number;
  right: number;
  y: number;
  material: number;
  /** Original grid level when connected runs are brought to one surface. */
  sourceY?: number;
}

export const LIQUID_SURFACE_REACH = 6;

type WangLayer = { width: number; mapH?: number; buffer?: Uint8Array | null };

/** Resolve the biome-specific spawn palette once per layer, before the live
 * grid or the shared CPU/GPU bake snapshot consumes the terrain copy. */
export function liquidTerrainLayers<T extends WangLayer & { biomeName: string }>(
  layers: readonly T[], config: Readonly<Record<string, { color?: number } | undefined>> | undefined,
  tables: Pick<MaterialTables, 'COLOR_TO_ID' | 'SPAWN_BY_BIOME' | 'ALL_SPAWN'>, liquids: ReadonlySet<number>,
): T[] {
  return layers.map(layer => {
    const color = (config?.[layer.biomeName]?.color ?? 0) & 0xffffff;
    return liquidSpawnLayer(layer, tables.COLOR_TO_ID, tables.SPAWN_BY_BIOME.get(color) ?? tables.ALL_SPAWN, liquids);
  });
}

// A Wang spawn marker has zero coverage. Inside a pool, interpolation
// magnifies that one sample into a dark pocket about ten world pixels wide.
// Restore surrounded markers and submerged markers against a sloping
// solid bed. Never bridge open air, dissimilar liquids or adjacent spawns.
// Read the original neighbors throughout so repairs cannot propagate.
export function liquidSpawnLayer<T extends WangLayer>(
  layer: T, colors: ReadonlyMap<number, number>, spawns: ReadonlySet<number>, liquids: ReadonlySet<number>,
): T {
  const { buffer, width, mapH = 0 } = layer;
  if (!buffer || width < 3 || mapH < 3 || !spawns.size) return layer;
  const stride = 3 * width;
  let corrected: Uint8Array | undefined;
  const rgb = (p: number) => buffer[p] << 16 | buffer[p + 1] << 8 | buffer[p + 2];
  const bed = (p: number) => buffer[p] > 0 && buffer[p] === buffer[p + 1] && buffer[p] === buffer[p + 2];
  // The first four rows are generator padding. Do not bridge a region edge.
  for (let y = 5; y < mapH + 3; y++) {
    const end = (y + 1) * stride - 3;
    for (let p = y * stride + 3; p < end; p += 3) {
      if (buffer[p] === buffer[p + 1] && buffer[p] === buffer[p + 2]) continue;
      const left = rgb(p - 3), right = rgb(p + 3), above = rgb(p - stride);
      let source = p - 3;
      if (left === right) {
        if (left !== above && left !== rgb(p + stride)) continue;
      } else {
        // The marker can occupy the last wet cell in a row. Require a
        // contiguous corner of water and solid fill on the dry sides.
        if (above !== left && above !== right) continue;
        const step = above === left ? -3 : 3;
        if (!bed(p - step) || !bed(p + stride) || rgb(p - stride + step) !== above) continue;
        source = p + step;
      }
      const water = rgb(source);
      if (!water || water === rgb(p)) continue;
      const id = colors.get(water);
      if (id === undefined || !liquids.has(id) || spawns.has(water) || !spawns.has(rgb(p))) continue;
      // The terrain upload owns this copy. Keep the generation, original
      // spawn color, search index and worker inputs intact.
      (corrected ??= buffer.slice()).copyWithin(p, source, source + 3);
    }
  }
  return corrected ? { ...layer, buffer: corrected } : layer;
}

/** Straight liquid/air runs authored in the Wang lattice are level surfaces.
 * Edge-warp noise must not turn their free surface into a powder/rock edge.
 * Keep the cave wall/bottom samples; this is not a full fluid/reaction simulator. */
export function findLiquidSurfaces(
  lattice: Omit<TerrainSamples, 'chunkCovered'>,
  ids: Set<number>,
  width: number,
  offsetY = 0,
  nativeRuns?: Uint32Array,
): LiquidSurface[] {
  const surfaces: LiquidSurface[] = [], rows: number[] = [],
    { GW, mat, cov, sparse } = lattice;
  const add = (from: number, x: number, y: number, material: number, above: number) => {
    // Invert the lattice's smoothstep interpolation at coverage 0.5.
    // An explicit AIR node has coverage -1, unlike an untouched zero node.
    const coverage = (0.5 - above) / (1 - above);
    const fraction = 0.5 - Math.sin(Math.asin(1 - 2 * coverage) / 3);
    surfaces.push({
      left: from * 10 - width * 256 - 5,
      right: x * 10 - width * 256 - 5,
      y: Math.ceil((y - 1 + fraction) * 10 - 7168 - 0.5) + offsetY,
      material,
    });
    rows.push(y);
  };
  if (nativeRuns) {
    const coverage = new Float32Array(nativeRuns.buffer, nativeRuns.byteOffset, nativeRuns.length);
    for (let i = 0; i < nativeRuns.length; i += 4) {
      const from = nativeRuns[i] % GW;
      add(from, from + nativeRuns[i+1], Math.floor(nativeRuns[i] / GW), nativeRuns[i+2] - 1, coverage[i+3]);
    }
  } else scanLiquidRuns(lattice, ids, add);
  levelPools(surfaces, rows, width, GW, mat, cov, sparse);
  return surfaces;
}

function scanLiquidRuns({ GW, GH, mat, cov, sparse }: Omit<TerrainSamples, 'chunkCovered'>,
  ids: Set<number>, add: (from: number, x: number, y: number, material: number, above: number) => void) {
  // World lattices store material IDs plus one. Most samples can be
  // rejected without touching the coverage plane or the row above.
  const liquid = new Uint8Array(65536);
  for (const id of ids) if (Number.isInteger(id) && id >= -1 && id < 65535) liquid[id + 1] = 1;
  // The native compiler has already joined all horizontally touching
  // claims. Skip unclaimed gaps and still read the true cell above each run.
  const ranges = sparse?.ranges;
  let cursor = 0;
  for (let row = 0; row < (ranges ? ranges.length / 2 : GH); row++) {
    const origin = ranges ? ranges[row * 2] : row * GW;
    const y = ranges ? Math.floor(origin / GW) : row;
    const start = cursor, end = start + (ranges ? ranges[row * 2 + 1] : GW);
    cursor = end;
    if (!y) continue;
    const shift = origin - y * GW - start;
    for (let i = start; i < end;) {
      while (i < end && !liquid[mat[i]]) i++;
      if (i === end) break;
      const code = mat[i];
      const prev = sparse ? sparse.index(i + shift, y - 1) : i - GW;
      const above = prev < 0 ? 0 : cov[prev];
      if (cov[i] < 0.5 || above >= 0.5 || (mat[prev] > 1 && mat[prev] !== code)) {
        i++;
        continue;
      }
      const from = i++ + shift;
      while (i < end && mat[i] === code && cov[i] >= 0.5) {
        const up = sparse ? sparse.index(i + shift, y - 1) : i - GW;
        if ((up < 0 ? 0 : cov[up]) !== above || (mat[up] > 1 && mat[up] !== code)) break;
        i++;
      }
      const x = i + shift, material = code - 1;
      if (x - from < 2) continue; // droplets/single-cell deposits are not authored pools
      add(from, x, y, material, above);
    }
  }
}

function levelPools(surfaces: LiquidSurface[], rows: number[], width: number, GW: number,
  mat: Uint16Array, cov: Float32Array, sparse: TerrainSamples['sparse']) {
  // A pool can straddle two lattice rows. Independent row-wise leveling
  // otherwise leaves a 10px stair in one connected fluid. Join touching runs
  // only when the actual liquid cells share an edge below the higher surface.
  // This is a sparse pass over surfaces, not another world-sized flood fill.
  const starts = new Map<number, number[]>();
  const parents = surfaces.map((_, i) => i);
  const root = (i: number): number => {
    while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; }
    return i;
  };
  surfaces.forEach((s, i) => {
    const list = starts.get(s.left) ?? [];
    list.push(i); starts.set(s.left, list);
  });
  surfaces.forEach((left, i) => {
    for (const j of starts.get(left.right) ?? []) {
      const right = surfaces[j];
      if (left.material !== right.material || Math.abs(rows[i] - rows[j]) > 1) continue;
      const x = (left.right + width * 256 + 5) / 10;
      if (x <= 0 || x >= GW) continue;
      const y = Math.max(rows[i], rows[j]);
      const cell = sparse ? sparse.index(x, y) : y * GW + x;
      const before = sparse ? sparse.index(x - 1, y) : cell - 1;
      if (cov[before] < 0.5 || cov[cell] < 0.5 ||
          mat[before] !== left.material + 1 || mat[cell] !== left.material + 1) continue;
      parents[root(j)] = root(i);
    }
  });
  const totals = new Map<number, { width: number; area: number }>();
  surfaces.forEach((s, i) => {
    const id = root(i), total = totals.get(id) ?? { width: 0, area: 0 };
    const span = s.right - s.left;
    total.width += span; total.area += span * s.y; totals.set(id, total);
  });
  surfaces.forEach((s, i) => {
    const total = totals.get(root(i))!;
    // Preserve the grid's nominal liquid area, rounded to one world pixel.
    const y = Math.round(total.area / total.width);
    if (y !== s.y) { s.sourceY = s.y; s.y = y; }
  });
}
export function createLiquidSurfacePainter(
  surfaces: LiquidSurface[],
  worldWidth: number,
) {
  const reach = LIQUID_SURFACE_REACH,
    index = surfaces.length ? new Flatbush(surfaces.length) : null;
  for (const s of surfaces)
    index!.add(s.left, Math.min(s.y, s.sourceY ?? s.y) - reach,
      s.right, Math.max(s.y, s.sourceY ?? s.y) + reach);
  index?.finish();
  return (
    pixels: Uint8ClampedArray,
    x: number,
    y: number,
    w: number,
    h: number,
    sample: (x: number, y: number) => number,
    color: (id: number, x: number, y: number) => number,
    materialChanged?: (pixel: number, material: number) => void,
  ) => {
    const p0 = Math.floor((x + worldWidth / 2) / worldWidth),
      p1 = Math.floor((x + w - 1 + worldWidth / 2) / worldWidth);
    for (let pw = p0; pw <= p1; pw++) {
      const offset = pw * worldWidth;
      for (const id of index?.search(x - offset, y, x + w - offset, y + h) ??
        []) {
        const s = surfaces[id];
        const top = Math.min(s.y, s.sourceY ?? s.y) - reach;
        const bottom = Math.max(s.y, s.sourceY ?? s.y) + reach;
        for (
          let wy = Math.max(y, top);
          wy < Math.min(y + h, bottom);
          wy++
        )
          for (
            let wx = Math.max(x, s.left + offset);
            wx < Math.min(x + w, s.right + offset);
            wx++
          ) {
            const existing = sample(wx, wy);
            // Never erase rock, powder, or a different liquid to level this one.
            if (existing !== 0 && existing !== s.material) continue;
            const i = ((wy - y) * w + wx - x) * 4;
            if (wy < s.y) {
              if (existing === s.material) {
                pixels.fill(0, i, i + 4);
                materialChanged?.(i / 4, 0);
              }
            } else if (existing === 0 && sample(wx, bottom) === s.material) {
              writeRGBA(pixels, i, color(s.material, wx, wy));
              materialChanged?.(i / 4, s.material);
            }
          }
      }
    }
  };
}
