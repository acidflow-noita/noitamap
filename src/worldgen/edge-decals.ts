/*! EdgeGraphics behavior adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm.
 * MIT license, see wands/LICENSE.txt. */
import { EDGE_ATLAS_HEIGHT, EDGE_ATLAS_WIDTH, EDGE_ENTRIES_BY_MATERIAL,
  EDGE_IMAGES, MATERIAL_TYPE_BY_NAME } from 'noita-telescope-full-pixels/engine_resolve/edge_data.js';
import { BIOME_ENGINE, MATERIAL_NAMES_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { resolveCellFull } from 'noita-telescope-full-pixels/engine_resolve/chunk_wobble.js';
import { SKIP_SEAM_EDGE_BIOMES } from './scene-assets';
import { fetchWorldAsset } from './terrain-assets';

export const EDGE_DECAL_HALO = 32;
export const EDGE_TYPE_COLOR_EDGE_PIXELS = 0, EDGE_TYPE_EVERYWHERE = 1;
export const EDGE_TYPE_CARDINAL_DIRECTIONS = 2, EDGE_TYPE_NORMAL_BASED = 3;

const ROTATE = 1, COLUMN = 2, ROW = 4;
const CHUNK = 512, SEAM = 8;
type Rule = [kind: number, percent: number, overwrite: number, matchMaterial: number,
  matchType: number, color: number, images: number[]];
type Sprite = [x: number, y: number, w: number, h: number, min: number, max: number, flags: number];
type Scene = {
  x: number; y: number; width: number; height: number; grid: Int16Array;
  artMask?: Uint8Array | null; skipEdges?: boolean; edgeEligible?: boolean;
};
type Options = {
  chunkShiftX?: number; chunkShiftY?: number; inset?: number; mapWidth?: number;
  biomeData?: { pixels: ArrayLike<number> }; scenes?: Scene[];
  stats?: { terrainStamped?: number; afterScenes?: number; sceneCells?: number };
};
type Tile = {
  width: number; height: number; x: number; y: number; mat: Int16Array;
  atlas: Uint32Array; out: Uint32Array; covered?: Uint8Array; probes?: Int32Array;
};
const images: Sprite[] = EDGE_IMAGES;
const rules: (Rule[] | undefined)[] = MATERIAL_NAMES_BY_ID.map((name: string) =>
  name ? EDGE_ENTRIES_BY_MATERIAL[name] : undefined);
const classes = Int8Array.from(MATERIAL_NAMES_BY_ID as string[], name => MATERIAL_TYPE_BY_NAME[name] ?? 0);
const quiet = new Set<number>();
for (const biome of BIOME_ENGINE) {
  const color = biome.color & 0xffffff;
  if (biome.noiseBiomeEdges === false) quiet.add(color);
  else quiet.delete(color);
}
const hasNoise = (color: number) => !quiet.has(color);
const reach = 1 + images.reduce((max, [, , w, h, , , flags]) =>
  Math.max(max, (flags & COLUMN ? h : flags & ROW ? w : Math.max(w, h)) >> 1), 0);

let pixels: Uint8Array | undefined;
let words: Uint32Array | undefined;
let loading: Promise<Uint8Array> | undefined;
export function setEdgeDecalAtlas(source: Uint8Array | ArrayBuffer) {
  const data = source instanceof Uint8Array ? source : new Uint8Array(source);
  if (data.length !== EDGE_ATLAS_WIDTH * EDGE_ATLAS_HEIGHT * 4)
    throw Error('edge atlas size mismatch: ' + data.length + ' bytes for ' + EDGE_ATLAS_WIDTH + 'x' + EDGE_ATLAS_HEIGHT);
  pixels = data;
  words = data.byteOffset % 4 ? undefined : new Uint32Array(data.buffer, data.byteOffset, data.length / 4);
  return data;
}
export function initEdgeDecalAtlas() {
  return loading ??= fetchWorldAsset('../data/edge_atlas.bin').then(async response => {
    if (!response.ok) throw Error('edge atlas fetch failed');
    return setEdgeDecalAtlas(await response.arrayBuffer());
  });
}
export function edgeDecalAtlasReady() { return !!pixels; }

// Split the coordinate mix into a common row term and an entry-specific
// stream. Unused draws have no state, including the 100 percent rolls.
function draw(position: number, index: number) {
  let v = position ^ Math.imul(index, 0x85ebca6b);
  v = Math.imul(v ^ (v >>> 16), 0x85ebca6b);
  v = Math.imul(v ^ (v >>> 13), 0xc2b2ae35);
  return (v ^ (v >>> 16)) >>> 0;
}

// Keep the original double-precision rays. At very small coordinates,
// adding nearly zero can round to the next lower pixel. Use the full
// floor calculation near the border instead of quantizing those samples.
const rays = Array.from({ length: 16 }, (_, i) => {
  const angle = i * (Math.PI / 8);
  return [-5 * Math.sin(angle), 5 * Math.cos(angle)];
});
function sampleOffsets(width: number) {
  const result = new Int32Array(64);
  let at = 0;
  for (const [dx, dy] of rays) for (let step = 1; step <= 4; step++) {
    const x = Math.floor(16 + dx / 5 * step) - 16;
    const y = Math.floor(16 + dy / 5 * step) - 16;
    result[at++] = y * width + x;
  }
  return result;
}
const turn = 2 * Math.PI;
function normal(tile: Tile, x: number, y: number, id: number, sameType: number) {
  const { mat, width, height } = tile;
  const offsets = tile.probes ??= sampleOffsets(width);
  const inside = x >= 16 && y >= 16 && x + 4 < width && y + 4 < height;
  const center = y * width + x, kind = classes[id];
  let sx = 0, sy = 0, hit = false;
  for (let d = 0; d < 16; d++) {
    const dx = rays[d][0], dy = rays[d][1];
    for (let step = 0; step < 4; step++) {
      let index: number;
      if (inside) index = center + offsets[d * 4 + step];
      else {
        const u = Math.floor(x + dx / 5 * (step + 1)), v = Math.floor(y + dy / 5 * (step + 1));
        if (u < 0 || v < 0 || u >= width || v >= height) break;
        index = v * width + u;
      }
      const other = mat[index];
      if (other === id || (sameType && other > 0 && classes[other] === kind)) continue;
      hit = true;
      sx -= dx; sy -= dy;
      break;
    }
  }
  if (!hit) return -1;
  const length = Math.sqrt(sx * sx + sy * sy);
  return length ? ((Math.atan2(sy / length, sx / length) % turn + turn) % turn) * (180 / Math.PI) : 0;
}

// Nine row-major bits, including the center. A mask losing fewer than
// two matches is interior, regardless of the material's decal rule.
function materialMask(mat: Int16Array, i: number, w: number, id: number) {
  return 16 | (mat[i-w-1] === id ? 1 : 0) | (mat[i-w] === id ? 2 : 0) | (mat[i-w+1] === id ? 4 : 0)
    | (mat[i-1] === id ? 8 : 0) | (mat[i+1] === id ? 32 : 0)
    | (mat[i+w-1] === id ? 64 : 0) | (mat[i+w] === id ? 128 : 0) | (mat[i+w+1] === id ? 256 : 0);
}
function classMask(mat: Int16Array, i: number, w: number, type: number) {
  let bits = 0, bit = 1;
  for (let row = i - w; row <= i + w; row += w) for (let j = row - 1; j <= row + 1; j++, bit <<= 1) {
    const other = mat[j];
    if (other > 0 && classes[other] === type) bits |= bit;
  }
  return bits;
}
function interior(mask: number) {
  const absent = mask ^ 511;
  return !(absent & (absent - 1));
}
function cardinal(mask: number) {
  if (interior(mask)) return 0;
  if ((mask & 73) === 73) return 180;
  if ((mask & 7) === 7) return 270;
  return (mask & 448) === 448 ? 90 : 0;
}

// Traverse atlas words with signed strides so flipping and transposing
// cost no per-pixel branches. A nonzero RGB word with zero alpha still
// reserves a destination, just like a visible pixel.
function blit(tile: Tile, image: Sprite, x: number, y: number, id: number, overwrite: number,
  position: number, stream: number, clipX: number, clipY: number) {
  const iw = image[2], ih = image[3], flags = image[6];
  let w = iw, h = ih, du = 1, dv = EDGE_ATLAS_WIDTH;
  let source = image[1] * EDGE_ATLAS_WIDTH + image[0], turn90 = false;
  if (flags & ROTATE) {
    if (draw(position, stream + 2) > 0x80000000) { source += iw - 1; du = -1; }
    if (draw(position, stream + 3) > 0x80000000) { source += (ih - 1) * dv; dv = -dv; }
    turn90 = draw(position, stream + 4) > 0x80000000;
  }
  if (flags & COLUMN) {
    w = 1;
    source += (((tile.x + x) % iw + iw) % iw) * du;
  } else if (flags & ROW) {
    h = 1;
    source += (((tile.y + y) % ih + ih) % ih) * dv;
  } else if (turn90) {
    w = ih; h = iw;
    const tmp = du; du = dv; dv = tmp;
  }
  const { width, height, mat, out, atlas, covered } = tile;
  const left = x - (w >> 1), top = y - (h >> 1);
  let x0 = Math.max(0, left), x1 = Math.min(width, left + w);
  let y0 = Math.max(0, top), y1 = Math.min(height, top + h);
  if (clipX !== Infinity) {
    x0 = Math.max(x0, clipX); x1 = Math.min(x1, clipX + CHUNK);
    y0 = Math.max(y0, clipY); y1 = Math.min(y1, clipY + CHUNK);
  }
  source += (x0 - left) * du + (y0 - top) * dv;
  for (let row = y0; row < y1; row++, source += dv) {
    let dst = row * width + x0;
    for (let p = source, end = dst + x1 - x0; dst < end; dst++, p += du) {
      if (mat[dst] !== id || (!overwrite && (out[dst] || covered?.[dst]))) continue;
      const texel = atlas[p];
      if (texel) out[dst] = texel;
    }
  }
}

const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
function tint(argb: number) {
  return littleEndian
    ? (argb & 0xff00ff00) | ((argb & 255) << 16) | ((argb >>> 16) & 255)
    : (argb << 8) | (argb >>> 24);
}

function span(tile: Tile, y: number, left: number, right: number, seedMix: number, clipX: number, clipY: number) {
  const { mat, width } = tile, row = y * width;
  const rowMix = seedMix ^ Math.imul(tile.y + y, 0x165667b1);
  for (let i = row + left, end = row + right; i < end; i++) {
    const id = mat[i];
    if (id <= 0) continue;
    const entries = rules[id];
    if (!entries) continue;
    const same = materialMask(mat, i, width, id);
    if (same === 511) {
      // A solid 3 × 3 window stays solid while the incoming column is
      // uniform. Test just those three cells over the rest of the run.
      while (i + 1 < end && mat[i + 2] === id &&
        mat[i + 2 - width] === id && mat[i + 2 + width] === id) i++;
      continue;
    }
    if (interior(same)) continue;
    stamp(tile, i - row, y, i, id, same, entries, rowMix, clipX, clipY);
  }
}

function stamp(tile: Tile, x: number, y: number, i: number, id: number, same: number, entries: Rule[],
  rowMix: number, clipX: number, clipY: number) {
  const { mat, width, out } = tile;
  const position = rowMix ^ Math.imul(tile.x + x, 0x27d4eb2d);
  let byType = 0;
  for (let e = 0; e < entries.length; e++) {
    const rule = entries[e], stream = e * 8, mode = rule[0];
    if (rule[1] < 1 && draw(position, stream) > rule[1] * 0x100000000) continue;
    const overwrite = rule[2], select = rule[6];
    let mask = same;
    if (mode !== EDGE_TYPE_NORMAL_BASED && !rule[3] && (rule[4] || mode === EDGE_TYPE_CARDINAL_DIRECTIONS))
      mask = byType ||= classMask(mat, i, width, classes[id]);
    if (mode !== EDGE_TYPE_NORMAL_BASED && (rule[3] || rule[4])) {
      // Exactly two or three of north, west, east and south must match.
      const cross = mask & 170;
      if (cross === 170 || !(cross & (cross - 1))) continue;
    }
    if (mode === EDGE_TYPE_COLOR_EDGE_PIXELS) {
      if ((rule[5] >>> 24) && (overwrite || (!out[i] && !tile.covered?.[i]))) out[i] = tint(rule[5]);
      continue;
    }
    let sx = x, sy = y, chosen: Sprite | undefined;
    const random = draw(position, stream + 1);
    if (mode === EDGE_TYPE_EVERYWHERE) {
      chosen = images[select[Math.floor(random / 0x100000000 * select.length)]];
    } else if (mode === EDGE_TYPE_CARDINAL_DIRECTIONS || mode === EDGE_TYPE_NORMAL_BASED) {
      const angle = mode === EDGE_TYPE_CARDINAL_DIRECTIONS ? cardinal(mask) : normal(tile, x, y, id, rule[4]);
      if (angle < 0) continue;
      const first = random % select.length;
      for (let k = 0; k < select.length; k++) {
        const sprite = images[select[(first + k) % select.length]];
        if (angle >= sprite[4] && angle < sprite[5]) { chosen = sprite; break; }
      }
      if (chosen && (chosen[6] & (ROW | COLUMN))) {
        if (angle >= 135 && angle < 225) sx++;
        else if (angle >= 225 && angle < 315) sy++;
      }
    }
    if (chosen) blit(tile, chosen, sx, sy, id, overwrite, position, stream, clipX, clipY);
  }
}

// Describe each intersecting chunk column with two seam strips and an
// interior. The row order is significant: terrain interiors stamp first,
// then seams cross chunk boundaries unless their source biome suppresses it.
function terrain(tile: Tile, margin: number, seedMix: number, options: Options) {
  const { x, y, width, height } = tile;
  if (margin * 2 >= width || margin * 2 >= height) return;
  const dx = options.chunkShiftX || 0, dy = options.chunkShiftY || 0;
  const columns = [];
  for (let left = margin; left < width - margin;) {
    const chunk = left - (Math.floor(x + left + dx) & 511);
    const right = Math.min(width - margin, chunk + CHUNK);
    const inner = Math.min(right, Math.max(left, chunk + SEAM));
    const outer = Math.max(inner, Math.min(right, chunk + CHUNK - SEAM));
    columns.push({ left, inner, outer, right, chunk, skip: false });
    left = right;
  }
  for (let v = margin; v < height - margin; v++) {
    const local = Math.floor(y + v + dy) & 511;
    if (local < SEAM || local >= CHUNK - SEAM) continue;
    for (const col of columns) span(tile, v, col.inner, col.outer, seedMix, col.chunk, v - local);
  }
  const mapWidth = options.mapWidth, map = options.biomeData;
  const lookup = mapWidth && map?.pixels ? {
    w: mapWidth,
    colorAt: (cx: number, cy: number) => (map.pixels[cy * mapWidth + cx] ?? 0) & 0xffffff,
  } : undefined;
  let previous = Infinity;
  const biome = { color: 0 };
  for (let v = margin; v < height - margin; v++) {
    const local = Math.floor(y + v + dy) & 511, chunk = v - local;
    if (lookup && previous !== chunk) {
      for (const col of columns) {
        resolveCellFull(lookup, x + col.chunk + 256, y + chunk + 256, hasNoise, biome);
        col.skip = SKIP_SEAM_EDGE_BIOMES.has(biome.color);
      }
      previous = chunk;
    }
    for (const col of columns) {
      if (col.skip) continue;
      if (local < SEAM || local >= CHUNK - SEAM) {
        span(tile, v, col.left, col.right, seedMix, Infinity, Infinity);
      } else {
        if (col.left < col.inner) span(tile, v, col.left, col.inner, seedMix, Infinity, Infinity);
        if (col.outer < col.right) span(tile, v, col.outer, col.right, seedMix, Infinity, Infinity);
      }
    }
  }
}

function eligible(scene: Scene) {
  if (scene.edgeEligible !== undefined) return scene.edgeEligible;
  const { grid, artMask } = scene;
  for (let p = 0, size = scene.width * scene.height; p < size; p++) {
    if (grid[p] > 0 && rules[grid[p]] && !(artMask && (artMask[p >> 3] & (128 >> (p & 7)))))
      return scene.edgeEligible = true;
  }
  return scene.edgeEligible = false;
}

function overlay(tile: Tile, scene: Scene, margin: number, seedMix: number) {
  const { width, height, mat, out } = tile;
  const { grid, artMask, width: w, height: h } = scene;
  const x = scene.x - tile.x, y = scene.y - tile.y;
  const x0 = Math.max(0, x), x1 = Math.min(width, x + w);
  const y0 = Math.max(0, y), y1 = Math.min(height, y + h);
  if (x0 >= x1 || y0 >= y1) return;
  if (artMask) tile.covered ??= new Uint8Array(width * height);
  const { covered } = tile;
  // Force air erases the earlier decal as well as the material. A covered
  // scene cell reserves its destination even if its decal word is zero.
  for (let v = y0; v < y1; v++) {
    let src = (v - y) * w + x0 - x;
    for (let dst = v * width + x0, end = v * width + x1; dst < end; dst++, src++) {
      const id = grid[src];
      if (id === -2) continue;
      mat[dst] = id;
      out[dst] = 0;
      if (covered) covered[dst] = id > 0 && artMask && (artMask[src >> 3] & (128 >> (src & 7))) ? 1 : 0;
    }
  }
  if (scene.skipEdges || !eligible(scene)) return;
  const left = Math.max(margin, x + 1), right = Math.min(width - margin, x + w - 1);
  const bottom = Math.min(height - margin, y + h - 1);
  for (let v = Math.max(margin, y + 1); v < bottom; v++)
    span(tile, v, left, right, seedMix, Infinity, Infinity);
}

function visible(rgba: Uint8ClampedArray) {
  let count = 0;
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i]) count++;
  return count;
}

/** Paint into one word per output cell. Only overlays with an art mask
 * need additional per-cell state. The material grid is intentionally
 * updated in scene order so later normals see the previous scenes. */
export function stampEdgeDecals(mat: Int16Array, width: number, height: number, x: number, y: number,
  worldSeed: number, options: Options = {}) {
  const result = new Uint8ClampedArray(width * height * 4);
  if (!pixels) return result;
  const tile: Tile = { width, height, x, y, mat, out: new Uint32Array(result.buffer),
    atlas: words ?? new Uint32Array(Uint8Array.from(pixels).buffer) };
  const margin = Math.max(1, (options.inset || 0) - reach);
  terrain(tile, margin, Math.imul(worldSeed, 0x9e3779b1), options);
  const { scenes, stats } = options;
  if (scenes) {
    if (stats) stats.terrainStamped = visible(result);
    const seedMix = Math.imul(worldSeed ^ 0x53434e45, 0x9e3779b1);
    for (const scene of scenes) overlay(tile, scene, margin, seedMix);
    if (stats) {
      let cells = 0;
      for (const scene of scenes) for (const id of scene.grid) if (id !== -2) cells++;
      stats.afterScenes = visible(result);
      stats.sceneCells = cells;
    }
  }
  return result;
}
