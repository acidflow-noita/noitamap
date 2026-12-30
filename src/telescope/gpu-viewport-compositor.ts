import { drawTerrainRect } from './terrain-point-draw';
import { spillRects, type TerrainSpill } from './terrain-spill';
import { STATIC_WET_FLAG } from '../liquids/simulation/pages';
import { LAB_FLOOR_ROWS } from '../liquids/lab-floor';
import lab from './lab-floor.json';
import { clippingPart } from './viewport-clipping-key';
import { TerrainFrameCache } from './terrain-frame-cache';
import { preparedWorldPart, readWorldPart, saveWorldParts } from "./prepared-world-cache";
import type { TerrainViewportInputs, TerrainViewportPlan } from './terrain-viewport-compositor';
import { renderWorkerViewport, terrainViewportBands, terrainViewportStrips } from './terrain-viewport-compositor';
export { createTerrainViewportCompositor } from './terrain-viewport-compositor';
import { WORLD_HEIGHT, WORLD_TOP } from './terrain-metadata';
import { createGenerationCheckpoint } from './generation-task';
import { linkTerrainProgram } from './terrain-shader-program';

export function readViewportClipping(world: string, bounds: Pick<TerrainViewportPlan, 'x' | 'y' | 'width' | 'height'>,
  variant: string) {
  return readWorldPart<Awaited<ReturnType<typeof buildClipping>>>(world, clippingPart(bounds, variant));
}

/** A transferred texture must be cloned before returning it to the UI. */
export function saveViewportClipping(world: string, bounds: Pick<TerrainViewportPlan, 'x' | 'y' | 'width' | 'height'>,
  variant: string | undefined, packed: Awaited<ReturnType<typeof buildClipping>>) {
  return saveWorldParts(world, clippingPart(bounds, variant), new Map([['', packed]]), 'clone');
}

/** One immutable integer texture holds ownership, spatial lists, scene rectangles
 * and packed material/air bits. No RGBA scene expansion occurs during navigation. */
export async function packViewportClipping(inputs: TerrainViewportInputs,
  bounds: { x: number; y: number; width: number; height: number }, signal: AbortSignal, fresh = false) {
  if (fresh && inputs.worldCacheKey) {
    const packed = await buildClipping(inputs, bounds, signal);
    await saveViewportClipping(inputs.worldCacheKey, bounds, inputs.clippingVariant, packed);
    return packed;
  }
  const key = clippingPart(bounds, inputs.clippingVariant);
  return preparedWorldPart(inputs.worldCacheKey, key, () =>
    buildClipping(inputs, bounds, signal), 'clone');
}

async function buildClipping(inputs: TerrainViewportInputs,
  bounds: { x: number; y: number; width: number; height: number }, signal: AbortSignal) {
  const checkpoint = createGenerationCheckpoint(signal);
  const center = inputs.center * 512;
  const left = Math.floor((Math.min(bounds.x, ...inputs.masks.map(m => m.x)) + center) / 512) * 512 - center;
  const top = Math.floor((Math.min(bounds.y, ...inputs.masks.map(m => m.y)) - WORLD_TOP) / 512) * 512 + WORLD_TOP;
  const right = Math.max(bounds.x + bounds.width, ...inputs.masks.map(m => m.x + m.width));
  const bottom = Math.max(bounds.y + bounds.height, ...inputs.masks.map(m => m.y + m.height));
  const columns = Math.ceil((right - left) / 512), rows = Math.ceil((bottom - top) / 512);
  if (columns * rows > 1_000_000) throw new Error('Terrain clipping grid exceeds its allocation limit');
  const lists: number[][] = Array.from({ length: columns * rows }, () => []);
  // One bit per 64 × 128 world pixels rules out scene lookups for most
  // terrain samples, including empty areas of chunks that contain a scene.
  const sceneCells = new Uint32Array(columns * rows);
  const bitPlanes: TerrainViewportInputs['masks'] = [], offsets: number[] = [];
  const known = new Map<Uint8Array, Map<Uint8Array | undefined, number>>();
  let bitWords = 0;
  for (let id = 0; id < inputs.masks.length; id++) {
    const pending = checkpoint(); if (pending) await pending;
    const mask = inputs.masks[id];
    let pairs = known.get(mask.bits);
    if (!pairs) known.set(mask.bits, pairs = new Map());
    let offset = pairs.get(mask.airBits);
    if (offset === undefined) {
      offset = bitWords;
      bitPlanes.push(mask);
      pairs.set(mask.airBits, offset);
      bitWords += Math.ceil(Math.max(mask.bits.length, mask.airBits?.length ?? 0) / 4);
    }
    offsets.push(offset);
    for (let y = Math.max(0, Math.floor((mask.y - top) / 512)); y < Math.min(rows, Math.ceil((mask.y + mask.height - top) / 512)); y++)
      for (let x = Math.max(0, Math.floor((mask.x - left) / 512)); x < Math.min(columns, Math.ceil((mask.x + mask.width - left) / 512)); x++)
        lists[y * columns + x].push(id);
    // Inclusive far edges also belong to a mask when Canvas samples an exact
    // pixel tie. Expand by one world pixel to cover float-coordinate rounding.
    const x0 = Math.max(0, Math.floor((mask.x - left - 1) / 64));
    const x1 = Math.min(columns * 8 - 1, Math.floor((mask.x + mask.width - left + 1) / 64));
    const y0 = Math.max(0, Math.floor((mask.y - top - 1) / 128));
    const y1 = Math.min(rows * 4 - 1, Math.floor((mask.y + mask.height - top + 1) / 128));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++)
      sceneCells[(y >> 2) * columns + (x >> 3)] |= 1 << ((y & 3) * 8 + (x & 7));
  }
  const records = columns * rows * 4, bits = records + inputs.masks.length * 8;
  const listStart = bits + bitWords;
  const data = new Uint32Array(listStart + lists.reduce((sum, list) => sum + list.length, 0));
  const floats = new Float32Array(data.buffer);
  let cursor = listStart;
  for (let y = 0; y < rows; y++) {
    const pause = checkpoint(); if (pause) await pause;
    for (let x = 0; x < columns; x++) {
      const i = y * columns + x, worldY = top + y * 512;
      const plane = Math.floor((worldY - WORLD_TOP) / WORLD_HEIGHT);
      const owner = inputs.owners[plane + 1];
      const cy = Math.floor((worldY - WORLD_TOP - plane * WORLD_HEIGHT) / 512);
      const cx = owner ? ((Math.floor((left + x * 512 + owner.width * 256) / 512) % owner.width) + owner.width) % owner.width : 0;
      data[i * 4] = owner && owner.owners[cy * owner.width + cx] >= 0 ? 1 : 0;
      data[i * 4 + 1] = cursor; data[i * 4 + 2] = lists[i].length;
      data[i * 4 + 3] = sceneCells[i];
      for (const id of lists[i]) data[cursor++] = records + id * 8;
    }
  }
  inputs.masks.forEach((mask, i) => {
    const offset = records + i * 8;
    floats[offset] = mask.x; floats[offset + 1] = mask.y;
    data[offset + 2] = mask.width; data[offset + 3] = mask.height;
    data[offset + 4] = bits + offsets[i];
    data[offset + 5] = Math.ceil(Math.max(mask.bits.length, mask.airBits?.length ?? 0) / 4);
  });
  cursor = bits;
  // Read little-endian words even for unaligned views into an archive.
  // Merge both planes directly into the final GPU buffer. Never read a
  // trailing byte from the following scene or retain a second packed copy.
  for (const mask of bitPlanes) {
    for (const plane of [mask.bits, mask.airBits]) {
      if (!plane?.length) continue;
      const view = new DataView(plane.buffer, plane.byteOffset, plane.byteLength);
      const words = plane.length >>> 2;
      for (let j = 0; j < words; j++) {
        if (j % 16384 === 0) { const pause = checkpoint(); if (pause) await pause; }
        data[cursor + j] |= view.getUint32(j * 4, true);
      }
      for (let b = words * 4; b < plane.length; b++)
        data[cursor + words] |= plane[b] << ((b & 3) * 8);
    }
    cursor += Math.ceil(Math.max(mask.bits.length, mask.airBits?.length ?? 0) / 4);
  }
  return { data, left, top, columns, rows };
}

// Append one shared background strip to the private GPU upload. The
// cached grid remains usable for other draw modes. Zero and one keep
// their existing meanings. A larger ownership word points to the strip.
let floorWords: Uint32Array | undefined;
function floorBackground() {
  if (floorWords) return floorWords;
  const indices = atob(lab.indices);
  const words = new Uint32Array(4 + 32 * LAB_FLOOR_ROWS);
  words.set(lab.palette);
  for (let p = 0; p < indices.length; p++)
    words[4 + (p >> 2)] |= indices.charCodeAt(p) << ((p & 3) * 8);
  return floorWords = words;
}

const vertex = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const fragment = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform sampler2D u_color;
uniform int u_pass;
uniform ivec4 u_previewBounds;
uniform int u_previewRow;
uniform usampler2D u_data;
uniform ivec2 u_address;
uniform ivec2 u_gridSize;
uniform ivec2 u_gridOrigin;
uniform ivec2 u_originInt;
uniform vec2 u_originFrac;
uniform vec2 u_size;
uniform float u_scale;
out vec4 color;
uvec4 recordAt(int index) {
  return texelFetch(u_data, ivec2(index & u_address.x, index >> u_address.y), 0);
}
uint word(int index) {
  return recordAt(index >> 2)[index & 3];
}
uvec4 chunk(ivec2 cell) {
  return recordAt(cell.y * u_gridSize.x + cell.x);
}
void main() {
  if (u_pass != 0) {
    // Pass 1 copies a completed frame. Pass 2 copies only verified spills
    // from the native color target, using the material pages as u_data.
    if (u_pass == 2) {
      vec2 screen = vec2(gl_FragCoord.x + u_size.x, u_size.y - gl_FragCoord.y);
      ivec2 w = u_originInt + ivec2(floor(u_originFrac + screen * u_scale));
      if (any(greaterThanEqual(uvec2(w - u_gridOrigin), uvec2(u_gridSize)))) discard;
      ivec2 pos = w - u_previewBounds.xy;
      if (any(greaterThanEqual(uvec2(pos), uvec2(u_previewBounds.zw)))) discard;
      int key = (pos.y >> 4) * (u_previewBounds.z >> 4) + (pos.x >> 4);
      // Each saved window has six index rows followed by its own pages.
      int page = int(word(u_previewRow * 2048 + key) & 32767u);
      if (page == 0) discard;
      int offset = (page - 1) * 256 + (pos.y & 15) * 16 + (pos.x & 15);
      if ((word((u_previewRow + 6) * 2048 + offset) & ${STATIC_WET_FLAG}u) == 0u) discard;
    }
    color = texelFetch(u_color, ivec2(gl_FragCoord.xy), 0);
    return;
  }
  vec2 pixel = vec2(gl_FragCoord.x, u_size.y - gl_FragCoord.y);
  vec2 world = u_originFrac + pixel * u_scale;
  ivec2 delta = u_originInt + ivec2(floor(world)) - u_gridOrigin;
  ivec2 cell = delta >> 9;
  color = vec4(0.0);
  if (any(lessThan(delta, ivec2(0))) || any(greaterThanEqual(cell, u_gridSize))) return;
  uvec4 info = chunk(cell);
  if (info.x == 0u) return;
  ivec2 xy = ivec2(gl_FragCoord.xy);
  color = texelFetch(u_color, xy, 0);
  ivec2 local = delta & 511;
  // At overview scale a single terrain sample may represent dozens of
  // world pixels. Attenuate isolated highlights before the scene cutouts.
  // Adjacent unowned chunks may contain an earlier camera's texture.
  if (u_scale > 3.0 && info.x == 1u) {
    ivec2 hi = ivec2(u_size) - 1;
    ivec2 stepSize = ivec2(ceil(u_scale));
    ivec2 loCell = (delta - stepSize) >> 9;
    ivec2 hiCell = (delta + stepSize) >> 9;
    vec4 adjacent = vec4(0.);
    adjacent += loCell.x == cell.x || (loCell.x >= 0 && chunk(ivec2(loCell.x, cell.y)).x == 1u)
        ? texelFetch(u_color, max(xy - ivec2(1, 0), ivec2(0)), 0) : color;
    adjacent += hiCell.x == cell.x || (hiCell.x < u_gridSize.x && chunk(ivec2(hiCell.x, cell.y)).x == 1u)
        ? texelFetch(u_color, min(xy + ivec2(1, 0), hi), 0) : color;
    adjacent += loCell.y == cell.y || (loCell.y >= 0 && chunk(ivec2(cell.x, loCell.y)).x == 1u)
        ? texelFetch(u_color, min(xy + ivec2(0, 1), hi), 0) : color;
    adjacent += hiCell.y == cell.y || (hiCell.y < u_gridSize.y && chunk(ivec2(cell.x, hiCell.y)).x == 1u)
        ? texelFetch(u_color, max(xy - ivec2(0, 1), ivec2(0)), 0) : color;
    color = mix(color, adjacent * 0.25, 0.26 * smoothstep(3.0, 14.0, u_scale));
  }
  uint floorBase = info.x;
  // The baked tile and the direct camera round independently. Cover their
  // shared edge with one extra backdrop row, behind the actual foreground.
  // The texture wraps here and its last and first rows are identical.
  if (floorBase == 1u && local.y == 511 && cell.y + 1 < u_gridSize.y) {
    floorBase = chunk(cell + ivec2(0, 1)).x;
    local.y = 0;
  }
  if (floorBase > 1u) {
    if (local.y >= ${LAB_FLOOR_ROWS}) { color = vec4(0.0); return; }
    // The generated foreground is premultiplied. Empty cells reveal
    // the lab backdrop instead of the original rectangular rock tile.
    int base = int(floorBase);
    uint codes = word(base + 4 + local.y * 32 + (local.x >> 4));
    uint rgb = word(base + int((codes >> uint((local.x & 15) * 2)) & 3u));
    vec3 bg = vec3(uvec3(rgb, rgb >> 8u, rgb >> 16u) & 255u) / 255.0;
    color = vec4(color.rgb + (1.0 - color.a) * bg, 1.0);
    // Continue through the ordinary material and force-air cutouts.
  }
  ivec2 sub = (delta & 511) >> ivec2(6, 7);
  if ((info.w & (1u << uint(sub.y * 8 + sub.x))) == 0u || color == vec4(0.0)) return;
  vec2 halfPixel = vec2(u_scale * 0.5);
  ivec2 lo = max(ivec2(0), (u_originInt + ivec2(floor(world - halfPixel)) - u_gridOrigin) / 512);
  // Only masks containing this pixel centre can contribute. At a chunk
  // boundary the last texel of the preceding chunk can win an exact tie.
  lo = max(lo, cell - ivec2(equal(delta & 511, ivec2(0))));
  // Walk the same bins in row order with one mask cursor. Nested
  // loops here make the first program link expensive on Windows ANGLE.
  // Almost every pixel can reuse the chunk already fetched above.
  ivec2 bin = lo;
  uvec4 entry = bin == cell ? info : chunk(bin);
  int cursor = int(entry.y), remaining = int(entry.z);
  while (true) {
    if (remaining <= 0) {
      if (bin.x < cell.x) bin.x++;
      else {
        if (bin.y >= cell.y) break;
        bin = ivec2(lo.x, bin.y + 1);
      }
      entry = bin == cell ? info : chunk(bin);
      cursor = int(entry.y);
      remaining = int(entry.z);
      continue;
    }
    // Two aligned RGBA texels hold a mask rectangle and its bit-plane metadata.
    int meta = int(word(cursor));
    cursor++;
    remaining--;
    uvec4 shape = recordAt(meta >> 2);
    vec2 at = uintBitsToFloat(shape.xy) - vec2(u_originInt);
    ivec2 size = ivec2(shape.zw);
    vec2 overlap = max(vec2(0.0), min(world + halfPixel, at + vec2(size)) - max(world - halfPixel, at));
    if (overlap.x == 0.0 || overlap.y == 0.0) continue;
    // A scene spanning several bins is visited only at its nearest bin.
    ivec2 nearest = (u_originInt + ivec2(floor(clamp(world, at, at + vec2(size) - 0.001))) - u_gridOrigin) / 512;
    if (nearest != bin) continue;
    vec2 source = world - at;
    if (any(lessThan(source, vec2(0.0))) || any(greaterThan(source, vec2(size)))) continue;
    // Canvas nearest sampling chooses the lower pixel at exact ties.
    ivec2 sampleAt = ivec2(ceil(source)) - 1;
    if (any(lessThan(sampleAt, ivec2(0)))) continue;
    int bit = sampleAt.y * size.x + sampleAt.x;
    uvec4 mask = recordAt((meta >> 2) + 1);
    if ((bit >> 5) >= int(mask.y)) continue;
    if ((word(int(mask.x) + (bit >> 5)) & (1u << uint(bit & 31))) == 0u) continue;
    // Preserve Canvas rectangle coverage and integer premultiplied blending.
    vec2 axes = floor(min(vec2(1.0), overlap / u_scale) * 256.0 + 0.5);
    float coverage = min(255.0, floor(axes.x * axes.y / 256.0)) / 255.0;
    uvec4 product = uvec4(round(color * 255.0)) * uint(round(255.0 * (1.0 - coverage))) + 128u;
    color = vec4((product + (product >> 8u)) >> 8u) / 255.0;
  }
}`;

/** Merge matching runs of occupied chunks in adjacent rows. Include the
 * boundary pixels touched by fractional scales in each draw rectangle. */
function ownedTerrainRects(grid: Awaited<ReturnType<typeof packViewportClipping>>,
  view: { x: number; y: number; width: number; height: number; scale: number }) {
  const { data, left, top, columns, rows } = grid;
  const { x, y, width, height, scale } = view;
  // With an integer origin and step, all pixel centres are exactly
  // representable as half-integers. Use the same half-open ownership as
  // the fragment shader and avoid shading both margins of every run.
  const exact = Number.isInteger(scale) && Number.isInteger(x) && Number.isInteger(y)
    && Math.max(width, height) * scale <= (1 << 22);
  const startPixel = (s: number) => exact ? Math.ceil(s / scale - .5) : Math.floor(s / scale) - 1;
  const endPixel = (s: number) => exact ? Math.ceil(s / scale - .5) : Math.ceil(s / scale) + 1;
  const firstX = Math.max(0, Math.floor((x - left - 1) / 512));
  const endX = Math.min(columns, Math.ceil((x + width * scale - left + 1) / 512));
  const firstY = Math.max(0, Math.floor((y - top - 1) / 512));
  const endY = Math.min(rows, Math.ceil((y + height * scale - top + 1) / 512));
  const rects: { x: number; y: number; width: number; height: number }[] = [];
  let previous = new Map<number, typeof rects[number]>();
  for (let row = firstY; row < endY; row++) {
    const runs = new Map<number, typeof rects[number]>();
    const y0 = Math.max(0, startPixel(top + row * 512 - y));
    const y1 = Math.min(height, endPixel(top + (row + 1) * 512 - y));
    let col = firstX;
    while (col < endX && y1 > y0) {
      const owner = data[(row * columns + col) * 4];
      if (!owner) { col++; continue; }
      const start = col++;
      while (col < endX && data[(row * columns + col) * 4] === owner) col++;
      const bottom = owner === 1 ? y1 : Math.min(y1, endPixel(top + row * 512 + LAB_FLOOR_ROWS - y));
      if (bottom <= y0) continue;
      const x0 = Math.max(0, startPixel(left + start * 512 - x));
      const x1 = Math.min(width, endPixel(left + col * 512 - x));
      if (x1 <= x0) continue;
      const key = start * (columns + 1) + col;
      const rect = previous.get(key) ?? { x: x0, y: y0, width: x1 - x0, height: 0 };
      if (!rect.height) rects.push(rect);
      rect.height = bottom - rect.y;
      if (owner === 1) runs.set(key, rect);
    }
    previous = runs;
  }
  return rects;
}

/** Compose the same procedural samples and authored-scene cutouts entirely on
 * the GPU. Navigation performs no PNG encoding, bitmap transfer or readPixels. */
export interface ViewportProgram {
  program?: WebGLProgram;
  warming?: Promise<void>;
  released?: boolean;
}

/** A direct display already has a WebGL context. Link the clipping pass
 * only on its blank startup canvas, before the first texture upload. */
export function prewarmViewportProgram(gl: WebGL2RenderingContext, shared: ViewportProgram, statusAfter?: Promise<void>) {
  if (shared.released || shared.program || shared.warming) return;
  const program = gl.createProgram();
  if (!program) return;
  shared.warming = linkTerrainProgram(gl, program, vertex, fragment, { initializeCanvas: true, statusAfter }).then(() => {
    if (!shared.released && !gl.isContextLost()) shared.program = program;
  }).catch(() => {
    // A missing or restored context gets the normal retry on first draw.
  }).finally(() => {
    if (shared.program !== program) gl.deleteProgram(program);
    shared.warming = undefined;
  });
}

export async function createGPUViewportCompositor(
  renderer: any, inputs: TerrainViewportInputs,
  bounds: { x: number; y: number; width: number; height: number }, signal: AbortSignal,
  prepared?: Awaited<ReturnType<typeof packViewportClipping>>,
  shared?: ViewportProgram,
) {
  const grid = prepared ?? await packViewportClipping(inputs, bounds, signal);
  if (shared?.warming) await shared.warming;
  signal.throwIfAborted();
  const gl: WebGL2RenderingContext = renderer.gl;
  const maximum = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  // Keep a power-of-two row stride so each packed address uses only
  // shifts and masks, including on smaller adapters.
  const shift = Math.floor(Math.log2(Math.min(1024, maximum)));
  const floors = inputs.labFloors;
  const strip = floors?.length ? floorBackground() : undefined;
  const words = grid.data.length + (strip?.length ?? 0);
  const width = 1 << shift, height = Math.max(1, Math.ceil(words / (width * 4)));
  if (width > maximum || height > maximum) throw new Error('Terrain clipping texture exceeds GPU capacity');
  const payload = new Uint32Array(width * height * 4); payload.set(grid.data);
  if (strip && floors) {
    payload.set(strip, grid.data.length);
    for (const floor of floors) {
      const x = (floor.x - grid.left) / 512, y = (floor.y - grid.top) / 512;
      if (x >= 0 && x < grid.columns && y >= 0 && y < grid.rows)
        payload[(y * grid.columns + x) * 4] = grid.data.length;
    }
  }
  const packed = strip ? { ...grid, data: payload } : grid;
  // Only the direct renderer lends the linked program to subsequent
  // worlds on its own context. Every placement texture stays private.
  let borrowed = !!shared?.program;
  const program = shared?.program ?? gl.createProgram()!;
  const data = gl.createTexture()!, color = gl.createTexture()!;
  const terrainTarget = gl.createFramebuffer()!, transparent = new Float32Array(4);
  const views = new TerrainFrameCache(maximum, texture => gl.deleteTexture(texture));
  let disposed = false, frameWidth = 0, frameHeight = 0, capacityWidth = 0, capacityHeight = 0, camera = '';
  const dispose = () => {
    if (disposed) return; disposed = true;
    views.clear();
    if (!borrowed) gl.deleteProgram(program);
    gl.deleteTexture(data); gl.deleteTexture(color);
    gl.deleteFramebuffer(terrainTarget);
  };
  try {
    if (!borrowed) {
      await linkTerrainProgram(gl, program, vertex, fragment, { signal });
      signal.throwIfAborted();
      if (shared && !shared.released && !shared.program) {
        shared.program = program;
        borrowed = true;
      }
    }
    const configure = (texture: WebGLTexture) => {
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    };
    gl.activeTexture(gl.TEXTURE0); configure(data);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, width, height, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, payload);
    configure(color);
    const uniforms = Object.fromEntries(['color','pass','previewBounds','previewRow','data','address','gridSize','gridOrigin','originInt','originFrac','size','scale']
      .map(name => [name, gl.getUniformLocation(program, 'u_' + name)]));
    let spill: TerrainSpill | undefined;
    type Resources = { setPlane(plane: -1 | 0 | 1): void; render(view: any): any };
    function sizeOutput(plan: TerrainViewportPlan) {
      if (renderer.canvas.width !== plan.pixelWidth) renderer.canvas.width = plan.pixelWidth;
      if (renderer.canvas.height !== plan.pixelHeight) renderer.canvas.height = plan.pixelHeight;
    }
    let detached: { plan: TerrainViewportPlan; texture: WebGLTexture; canvas: HTMLCanvasElement } | undefined;
    function begin(plan: TerrainViewportPlan) {
      detached = undefined;
      if (disposed) throw new DOMException('Terrain view disposed', 'AbortError');
      if (plan.pixelWidth > maximum || plan.pixelHeight > maximum) throw new Error('Terrain viewport exceeds GPU capacity');
      // Resizing can synchronously wait for all prior GPU commands. Set up
      // the output before the expensive terrain draw to keep that wait off
      // the input thread, especially on software WebGL implementations.
      sizeOutput(plan);
      if (plan.temporaryView && (gl.drawingBufferWidth < plan.pixelWidth || gl.drawingBufferHeight < plan.pixelHeight))
        throw new Error('Insufficient drawing buffer for zoom margin');
      frameWidth = plan.pixelWidth; frameHeight = plan.pixelHeight;
      const key = [plan.x, plan.y, plan.scale, frameWidth, frameHeight, JSON.stringify(plan.samplingPlan)].join('/');
      if (camera === key) return key;
      // A cancelled partial upload no longer contains the previous camera.
      camera = '';
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, color);
      if (capacityWidth < frameWidth || capacityHeight < frameHeight || capacityWidth * capacityHeight > frameWidth * frameHeight * 4) {
        capacityWidth = Math.min(maximum, Math.ceil(frameWidth / 128) * 128);
        capacityHeight = Math.min(maximum, Math.ceil(frameHeight / 128) * 128);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, capacityWidth, capacityHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        // Unowned cells and unused padding start transparent.
        const previousTarget = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, terrainTarget);
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
        // A rejected resize can leave the previous (smaller) texture
        // attached to an otherwise complete framebuffer.
        if (plan.temporaryView && (gl.getError() !== gl.NO_ERROR ||
            gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)) {
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previousTarget);
          capacityWidth = capacityHeight = 0;
          throw new Error('Insufficient texture memory for zoom margin');
        }
        gl.clearBufferfv(gl.COLOR, 0, transparent);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previousTarget);
      }
      return key;
    }
    function drawRects(rectangles: ReturnType<typeof ownedTerrainRects>, bottom: number) {
      gl.enable(gl.SCISSOR_TEST);
      try {
        for (const rect of rectangles) {
          gl.scissor(rect.x, bottom - rect.y - rect.height, rect.width, rect.height);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
      } finally { gl.disable(gl.SCISSOR_TEST); }
    }
    function shade(resources: Resources, part: TerrainViewportPlan, row: number) {
      for (const { plane, offsetY, view } of terrainViewportStrips(part, inputs.center)) {
        // The compositing shader discards every unowned chunk. Avoid shading
        // those same pixels in the expensive terrain pass. Keep the original
        // camera and sample offsets so that noise is identical at each seam.
        const rectangles = ownedTerrainRects(packed, view);
        // A spill can cross into a wholly static chunk. Shade only the
        // additional area with the very same point or triangle program.
        if (spill && renderer.uniforms?.u_previewBounds) for (const rect of spillRects(spill, view)) {
          if (!rectangles.some(r => r.x <= rect.x && r.y <= rect.y &&
            r.x + r.width >= rect.x + rect.width && r.y + r.height >= rect.y + rect.height))
            rectangles.push(rect);
        }
        if (!rectangles.length) continue;
        resources.setPlane(plane);
        const bufferY = frameHeight - row - offsetY - view.height;
        const draw = () => {
          const pointRect = renderer.uniforms?.u_pointRect;
          if (!pointRect) return drawRects(rectangles, bufferY + view.height);
          // Vertex evaluation runs before scissor rejection. Submit only
          // owned cells and preserve the original pixel sampling origin.
          try {
            for (const rect of rectangles)
              drawTerrainRect(gl, pointRect, rect.x, bufferY + view.height - rect.y - rect.height,
                rect.width, rect.height);
          } finally { gl.viewport(0, bufferY, view.width, view.height); }
        };
        if (!resources.render({ ...view, target: { x: 0, y: bufferY, draw } })) throw new Error('GPU terrain draw unavailable');
      }
    }
    function upload(resources: Resources, part: TerrainViewportPlan, row: number) {
      const previousTarget = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, terrainTarget);
      try { shade(resources, part, row); }
      finally { gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previousTarget); }
    }
    function drawSpill(value: TerrainSpill, plan: TerrainViewportPlan) {
      if (!renderer.uniforms?.u_previewBounds || !renderer.textures?.matMeta) return;
      for (const { offsetY, view } of terrainViewportStrips(plan, inputs.center)) {
        const rects = spillRects(value, view);
        if (!rects.length) continue;
        // Match GLTerrainRenderer.render, including the parent sampling
        // origin of subviews. Never fold a parallel world onto the main one.
        const x = view.camX - ((view.sampleWidth ?? view.width) / 2) / view.camZ - inputs.center * 512;
        const y = view.camY - ((view.sampleHeight ?? view.height) / 2) / view.camZ + WORLD_TOP;
        gl.uniform2i(uniforms.originInt, Math.floor(x), Math.floor(y));
        gl.uniform2f(uniforms.originFrac, x - Math.floor(x), y - Math.floor(y));
        gl.uniform2f(uniforms.size, view.sampleOffsetX ?? 0, plan.pixelHeight - offsetY + (view.sampleOffsetY ?? 0));
        gl.uniform1f(uniforms.scale, 1 / view.camZ);
        gl.uniform1i(uniforms.pass, 2);
        gl.uniform2i(uniforms.gridOrigin, bounds.x, bounds.y);
        gl.uniform2i(uniforms.gridSize, bounds.width, bounds.height);
        const window = value.bounds;
        gl.uniform1i(uniforms.previewRow, value.row);
        gl.uniform4i(uniforms.previewBounds, window.x, window.y, window.width, window.height);
        // Unit 1 is the integer sampler already bound by composite(). No
        // new sampler or separate spill texture on a 16-unit adapter.
        gl.bindTexture(gl.TEXTURE_2D, renderer.textures.matMeta);
        gl.uniform2i(uniforms.address, 511, 9);
        for (const rect of rects) rect.y += offsetY;
        drawRects(rects, plan.pixelHeight);
      }
    }
    function composite(plan: TerrainViewportPlan, texture = color) {
      const { pixelWidth: frameWidth, pixelHeight: frameHeight } = plan;
      gl.viewport(0, 0, frameWidth, frameHeight);
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.activeTexture(gl.TEXTURE0 + 1); gl.bindTexture(gl.TEXTURE_2D, data);
      gl.uniform1i(uniforms.color, 0); gl.uniform1i(uniforms.data, 1);
      gl.uniform1i(uniforms.pass, Number(texture !== color));
      gl.uniform2i(uniforms.address, width - 1, shift);
      gl.uniform2i(uniforms.gridSize, packed.columns, packed.rows);
      gl.uniform2i(uniforms.gridOrigin, packed.left, packed.top);
      gl.uniform2i(uniforms.originInt, Math.floor(plan.x), Math.floor(plan.y));
      gl.uniform2f(uniforms.originFrac, plan.x - Math.floor(plan.x), plan.y - Math.floor(plan.y));
      gl.uniform2f(uniforms.size, frameWidth, frameHeight);
      gl.uniform1f(uniforms.scale, plan.scale);
      // The output contains only the owned terrain. On sparse wide maps
      // clear the holes and clip those same runs instead of processing
      // millions of transparent pixels. Account for per-draw overhead and
      // keep one full-screen draw for dense, empty, small or cached surfaces.
      const pixels = frameWidth * frameHeight;
      if (texture === color && pixels >= 1536 * 1024) {
        const rects = ownedTerrainRects(packed, { x: plan.x, y: plan.y, width: frameWidth, height: frameHeight, scale: plan.scale });
        const work = rects.reduce((sum, rect) => sum + rect.width * rect.height + 4096, 0);
        if (rects.length && work < pixels) {
          gl.clearBufferfv(gl.COLOR, 0, transparent);
          drawRects(rects, frameHeight);
          if (spill) drawSpill(spill, plan);
          return renderer.canvas as CanvasImageSource;
        }
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (spill && texture === color) drawSpill(spill, plan);
      return renderer.canvas as CanvasImageSource;
    }
    function render(resources: Resources, plan: TerrainViewportPlan) {
      const key = begin(plan);
      if (camera !== key) { upload(resources, plan, 0); camera = key; }
      return composite(plan);
    }
    function usable(texture: WebGLTexture) {
      const previous = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, terrainTarget);
      try {
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
        return gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      } finally {
        // Restore the terrain target and release its reference to the cached view.
        gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color, 0);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previous);
      }
    }
    return {
      bytes: payload.byteLength, render, dispose, views,
      covering: views.covering.bind(views),
      invalidateMaterials(value?: TerrainSpill) {
        // A display-only edit changes the shaded texture even at the same camera.
        spill = value;
        camera = '';
        detached = undefined;
        views.clear();
      },
      present(resources: Resources, plan: TerrainViewportPlan) {
        if (disposed) throw new DOMException('Terrain view disposed', 'AbortError');
        const cached = views.get(plan);
        const mounted = detached?.plan === plan && detached.texture === cached?.texture &&
          detached.canvas === renderer.canvas && renderer.canvas.isConnected === true;
        detached = undefined;
        if (mounted && gl.isContextLost()) throw new Error('Terrain GPU context lost');
        if (cached?.texture) {
          // An optional texture allocation can fail on low-memory adapters.
          // Only synchronize on a real return visit, once per retained view.
          if (!cached.checked && !usable(cached.texture)) {
            views.remove(plan);
            return render(resources, plan);
          }
          cached.checked = true;
          views.reserve(plan);
          // Firefox can present the preserved default buffer from the original
          // complete draw. A cached camera alone cannot prove that buffer is
          // still current. Any intervening draw, resize or lost context must
          // take the regular path. Keep WebKit's connected repaint intact.
          if (mounted && renderer.canvas.width === plan.pixelWidth && renderer.canvas.height === plan.pixelHeight &&
              gl.drawingBufferWidth === plan.pixelWidth && gl.drawingBufferHeight === plan.pixelHeight &&
              gl.getContextAttributes()?.preserveDrawingBuffer && !gl.isContextLost()) {
            return renderer.canvas as CanvasImageSource;
          }
          sizeOutput(plan);
          return composite(plan, cached.texture);
        }
        const frame = render(resources, plan);
        if (plan.inFlight || plan.temporaryView || gl.drawingBufferWidth < frameWidth || gl.drawingBufferHeight < frameHeight ||
            (gl.READ_FRAMEBUFFER_BINDING !== undefined && gl.getParameter(gl.READ_FRAMEBUFFER_BINDING))) return frame;
        const view = views.reserve(plan);
        if (!view) return frame;
        // Store the completed frame by a GPU-to-GPU copy. The dedicated
        // display context reads the default framebuffer here. Its terrain
        // shader writes to DRAW_FRAMEBUFFER only and restores it first.
        const texture = gl.createTexture();
        if (!texture) { views.remove(plan); return frame; }
        try {
          gl.activeTexture(gl.TEXTURE0); configure(texture);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, frameWidth, frameHeight, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, frameWidth, frameHeight);
        } catch { gl.deleteTexture(texture); views.remove(plan); return frame; }
        view.texture = texture;
        if (renderer.canvas.isConnected === false && typeof navigator !== 'undefined' &&
            /Windows.*Firefox\//.test(navigator.userAgent)) detached = { plan, texture, canvas: renderer.canvas };
        return frame;
      },
      async renderBitmap(resources: Resources, plan: TerrainViewportPlan, checkpoint: () => Promise<void>) {
        if (plan.pixelHeight > maximum) return renderWorkerViewport(plan, part => render(resources, part) as OffscreenCanvas, checkpoint);
        const key = begin(plan);
        if (camera !== key) {
          // Keep the entire image in one GPU texture. Each band can yield to a
          // newer wheel gesture without a GPU-to-2D copy or a partial display.
          for (const { row, part } of terrainViewportBands(plan)) {
            if (row) await checkpoint();
            upload(resources, part, row);
          }
          camera = key;
        }
        return (composite(plan) as OffscreenCanvas).transferToImageBitmap();
      },
    };
  } catch (error) { dispose(); throw error; }
}
