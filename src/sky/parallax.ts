import { prepareRidgeCloud, sceneryCamera, sceneryColumns, surfaceColumns } from './mountain-panorama.ts';
import type { StartingSky } from './start-state';

// Noita/config.xml and data/magic_numbers.xml. The foreground camera includes
// GRID_RENDER_BORDER on both sides in X, and a -1 virtual offset on each axis.
const gameView = { width: 427, height: 242, border: 2, offsetX: -1, offsetY: -1 };
const stockResolution = { width: 1280, height: 720 };
const centerX = gameView.width / 2 + gameView.border + gameView.offsetX;
const centerY = gameView.height / 2 + gameView.offsetY;
// Fixed in-game viewpoint in the snowy valley above the High Alchemist.
const panoramaCamera = { x: -4905, y: -141 };
const parallaxY = 50;
// The map spans the full world height. Unroll the native atmosphere once
// between the top of the captured world and the reference horizon.
const skyTop = -62 * 512;
const horizon = panoramaCamera.y - centerY + stockResolution.height * gameView.width / stockResolution.width;
function atmosphereRay(wy: number) {
  return 0.5 + (gameView.height - 1) * clamp((wy - skyTop) / (horizon - skyTop), 0, 1);
}
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi));

export interface SkySprite {
  width: number; height: number; alpha: Uint8Array;
  // The optional gradient image has colored texels. Other sprites are white masks.
  rgba?: Uint8Array | Uint8ClampedArray;
}
export type Palette = readonly (readonly number[])[];
export interface SkyArt {
  palette: Uint8Array;
  sprites: ReadonlyMap<number, SkySprite>;
}
export interface SkyRect { x: number; y: number; width: number; height: number; step: number }
/** World-space gameplay camera center, with optional Noita internal render dimensions. */
export interface SkyCamera { x: number; y: number; resolution?: { width: number; height: number } }
export interface SkyAtmosphere { gradientAlpha?: number; sunsetAlpha?: number; clouds?: number; fog?: number }

// noita.exe 0x888690 samples every twentieth bitmap row. The game interpolates
// the two adjacent columns of each row at time * (width - 1), at 0x8897e0.
export function readSkyPalette(bmp: ArrayBuffer): Uint8Array {
  const b = new DataView(bmp);
  if (b.getUint16(0) !== 0x424d || b.getInt32(18, true) !== 512 ||
      b.getInt32(22, true) !== 220 || b.getUint16(28, true) !== 24 || b.getUint32(30, true) !== 0)
    throw new Error('Unexpected Noita parallax palette');
  const offset = b.getUint32(10, true), colors = new Uint8Array(11 * 512 * 3);
  for (let row = 0; row < 11; row++) {
    const src = offset + (219 - row * 20) * 512 * 3;
    for (let x = 0; x < 512; x++) for (let ch = 0; ch < 3; ch++)
      colors[(row * 512 + x) * 3 + ch] = b.getUint8(src + x * 3 + 2 - ch);
  }
  return colors;
}

export function sampleSkyPalette(colors: Uint8Array, time: number): Palette {
  const pos = clamp(time, 0, 1) * 511, x = Math.floor(pos), t = pos - x;
  return Array.from({ length: 11 }, (_, row) => Array.from({ length: 3 }, (_, ch) => {
    const a = colors[(row * 512 + x) * 3 + ch], b = colors[(row * 512 + Math.min(x + 1, 511)) * 3 + ch];
    return Math.floor(a + (b - a) * t);
  }));
}

export const spriteFiles = [
  [1,'parallax_background'], [2,'parallax_sunset_line'], [3,'parallax_clounds_01'], [4,'parallax_clounds_02'],
  [5,'parallax_mountains_layer_01'], [6,'parallax_mountains_layer_02'], [7,'parallax_mountains_02'],
  [8,'storm_clouds_01'], [9,'storm_clouds_02'], [10,'storm_clouds_03'],
] as const;

// The sky artwork has many transparent rows and flat bands. Classify each
// source row once so painting a tile can skip or reuse its color exactly.
function classifySpriteRows({ width, height, alpha, rgba }: SkySprite) {
  const rows = new Uint8Array(height); // 0 transparent, 1 uniform, 2 textured
  for (let y = 0; y < height; y++) {
    const first = y * width;
    const a = alpha[first];
    rows[y] = a ? 1 : 0;
    for (let i = first + 1; i < first + width; i++) {
      if (alpha[i] !== a || (a && rgba && (rgba[i * 4] !== rgba[first * 4] ||
          rgba[i * 4 + 1] !== rgba[first * 4 + 1] || rgba[i * 4 + 2] !== rgba[first * 4 + 2]))) {
        rows[y] = 2;
        break;
      }
    }
  }
  return rows;
}

// A storm sheet starts with an opaque row at the upper edge of the game
// viewport. When unrolling the atmosphere above it, integrate its coverage
// over the expanding parallax footprint. This joins the original top row
// continuously without stretching its edge texels into vertical stripes.
function stormCap(sprite: SkySprite) {
  const sum = new Float64Array(sprite.height);
  for (let y = 1; y < sprite.height; y++) {
    let alpha = 0;
    for (let x = 0; x < sprite.width; x++) alpha += sprite.alpha[y * sprite.width + x];
    sum[y] = sum[y - 1] + alpha / sprite.width;
  }
  return (footprint: number) => {
    const end = Math.min(footprint, sprite.height - 1);
    const row = Math.floor(end);
    const fraction = end - row;
    return (sum[row] + (fraction ? (sum[row + 1] - sum[row]) * fraction : 0)) / footprint;
  };
}

// 0x888c80 sets the draw order and depth divisors. The panorama extends one
// set of registered gameplay views across the map. Texture sizes and
// cloud-to-mountain placement stay fixed when the user moves or zooms.
export function prepareSkyArt(art: SkyArt) {
  // The two ordinary clouds ease from their independent opening heights.
  // The fixed draw list at 0x888c80 interleaves the three storm sheets with
  // the mountains. Cloud cover changes the opacity and height of those sheets.
  const stack = [[1, 0, 0], [2, 0, 0], [3, 50, 0], [10, 45, 0],
    [7, 40, 42.74], [4, 30, 0], [9, 35, 0],
    [6, 25, 39.49], [5, 25, 39.49], [8, 20, 0]];
  const foreground = art.sprites.get(6);
  const foregroundColumns = foreground && sceneryColumns(6, foreground, stockResolution.width / gameView.width / 25);
  // The distant ridge lies between the two ordinary cloud banks. Freeze their
  // common camera before applying each sheet's own parallax rate and drift.
  const ridge = art.sprites.get(7);
  const ridgeCamera = ridge && sceneryCamera(7, ridge, stockResolution.width / gameView.width / 40);
  return stack.flatMap(([id, depth, offsetY]) => {
    const sprite = art.sprites.get(id);
    if (!sprite) return [];
    const rate = depth ? stockResolution.width / gameView.width / depth : 0;
    const drifting = id === 3 || id === 4 || id >= 8;
    const fixed = drifting ? undefined :
      foregroundColumns && (id === 5 || id === 6) && foreground?.width === sprite.width
        ? foregroundColumns : sceneryColumns(id, sprite, rate, 0, id === 7 ? ridgeCamera : undefined);
    const cloud = ridgeCamera && (id === 3 || id === 4) ? prepareRidgeCloud(sprite, rate, ridgeCamera) : undefined;
    // 0x889448 inserts a copy of bitmap row zero before the first row.
    // The base and first sprite therefore share row zero at draw time.
    const rows = classifySpriteRows(sprite), cap = id >= 8 ? stormCap(sprite) : undefined;
    return [(state: StartingSky, colors: Palette) => {
      const phase = drifting ? state.cloudDrift * 50 / depth : 0;
      const panoramaColumn = fixed ?? cloud?.(phase) ?? sceneryColumns(id, sprite, rate, phase);
      return { ...sprite, id, depth, phase, color: colors[id - 1], rows, panoramaColumn, cap,
        offsetY: id === 3 ? state.cloud1Y : id === 4 ? state.cloud2Y : offsetY };
    }];
  });
}

export function createSkyPainter(art: SkyArt, state: StartingSky, worldWidth = 70 * 512,
  prepared = prepareSkyArt(art)) {
  const colors = sampleSkyPalette(art.palette, state.time);
  const sprites = prepared.map(build => build(state, colors));
  const night = clamp((0.55 - Math.abs(state.time - 0.57) - 0.4) * 10, 0, 1);
  const fogColor = 255 * (0.7 - 0.5 * night); // post_final.frag background fog
  return function paint({ x, y, width, height, step }: SkyRect, mask: Uint8Array,
    camera?: SkyCamera, atmosphere: SkyAtmosphere = {}) {
    if (mask.length !== width * height) throw new Error('Wrong sky mask dimensions');
    const rgba = new Uint8ClampedArray(width * height * 4);
    const packed = new Uint32Array(rgba.buffer);
    const fog = clamp(atmosphere.fog ?? state.fog, 0, 1);
    // At full fog the final shader replaces every panorama sample with the
    // same value. Only silhouette coverage and the later biome grade survive.
    if (!camera && fog === 1) {
      for (let i = 0; i < mask.length; i++) {
        if (!mask[i]) continue;
        const pixel = i * 4;
        rgba[pixel] = rgba[pixel + 1] = rgba[pixel + 2] = fogColor;
        rgba[pixel + 3] = mask[i];
      }
      return rgba;
    }
    const viewWidth = gameView.width;
    const resolution = camera?.resolution ?? stockResolution;
    // 0x6afedb scales the foreground transform by internal W / virtual W.
    // 0x636849 applies the virtual offsets before multiplying the camera
    // translation; 0x6f21d0 passes that translation directly to the sky.
    const scale = resolution.width / viewWidth;
    const viewHeight = resolution.height / scale;
    const view = camera ?? panoramaCamera;
    const frameLeft = view.x - centerX;
    const surface = camera ? undefined : surfaceColumns(x, step, width, undefined, worldWidth);
    const clouds = clamp(atmosphere.clouds ?? state.clouds, 0, 1);
    const stormY = 130 - 90 * clouds;
    const layers = sprites.flatMap(layer => {
      let opacity = 1;
      if (layer.id === 1) opacity = state.noGradient ? atmosphere.gradientAlpha ?? 0 : 0;
      if (layer.id === 2) opacity = atmosphere.sunsetAlpha ?? 1;
      if (layer.id >= 8) opacity = clouds * 0.6;
      if (opacity < 1 / 255) return [];
      // Native sends the vertex color (including alpha) as packed bytes.
      const columns = new Int32Array(width);
      const rate = layer.depth ? scale / layer.depth : 0;
      if (surface) {
        for (const { first, end, view } of surface.spans) {
          const sample = layer.panoramaColumn(view);
          for (let col = first; col < end; col++) columns[col] = sample(x + (col + 0.5) * step);
        }
      } else {
        for (let col = 0; col < width; col++) {
          const wx = x + (col + 0.5) * step;
          const tx = Math.floor(wx - frameLeft + frameLeft * rate + layer.phase) % layer.width;
          columns[col] = tx < 0 ? tx + layer.width : tx;
        }
      }
      return [{ ...layer, columns, rate, opacity: Math.trunc(clamp(opacity, 0, 1) * 255) / 255 }];
    });
    function paintRows(first: number, end: number, elevation: number, from: number, to: number) {
      for (let row = from; row < to; row++) {
        // Small spans follow the surface height. The far side of a ridge
        // can be completely concealed by its capture mask.
        const offset = row * width;
        let visible = first;
        while (visible < end && !mask[offset + visible]) ++visible;
        if (visible === end) continue;
        const wy = y + (row + 0.5) * step;
        // Above the registered scenery the whole map shares one atmosphere.
        const surfaceWeight = camera ? 1 : clamp((wy + 1024) / 512, 0, 1);
        const frameTop = panoramaCamera.y + (elevation - panoramaCamera.y) * surfaceWeight - centerY;
        const frameY = wy - frameTop;
        if (camera && (frameY < 0 || frameY >= viewHeight)) continue;
        const sy = camera ? frameY : atmosphereRay(wy);
        // The shader reads the unclamped UV of the 16px white base texture.
        const mix = state.noGradient ? 1 : clamp(sy / 16 * 0.15, 0, 1.4) - 0.05;
        const baseR = colors[0][0] * (0.5 + 0.5 * mix);
        const baseG = colors[0][1] * (0.55 + 0.45 * mix);
        const baseB = colors[0][2] * (0.7 + 0.3 * mix);
        const strips: { layer: typeof layers[number]; offset: number; nextOffset: number;
          blend: number; opacity: number; capAlpha?: number }[] = [];
        let uniform = true;
        for (const layer of layers) {
          // The sunset is a horizon band in screen space. Keep it at the
          // registered horizon, even when the underlying gradient spans the sky.
          let v = sy, opacity = layer.opacity;
          if (!camera && layer.id === 2) {
            if (frameY >= 0) v = Math.min(frameY, viewHeight - 0.5);
            // The authored horizon sheet starts transparent. Blend the upper
            // atmosphere into its first row over the full height of the world.
            else opacity *= clamp(-frameY / (frameTop - skyTop), 0, 1);
          }
          let capAlpha: number | undefined;
          if (layer.depth) {
            const storm = layer.id >= 8;
            const top = -frameTop * layer.rate - (storm ? stormY : layer.offsetY) - parallaxY;
            // Gameplay clips storm tops to the screen. A fixed atlas can extend
            // above that screen, where the authored coverage supplies the cap.
            const quadTop = storm ? Math.min(0, top) : Math.max(viewHeight - layer.height, top);
            const localY = frameY - quadTop;
            const extent = storm ? layer.height : viewWidth;
            // 0x888420 offsets only the top UV by one texel for scenery quads.
            v = 1 + localY * (1 - 1 / extent);
            if (!camera && localY < 0 && layer.cap) {
              capAlpha = layer.cap(1 - localY / layer.depth);
              v = 1;
            } else if (localY < 0 || ((camera || storm) && localY >= extent)) continue;
            else if (!camera && !storm) v = Math.min(v, layer.height - 1);
          }
          const texY = !camera && !layer.depth ? Math.max(0, v - 0.5) : v;
          const ty = Math.floor(texY) % layer.height;
          const blend = !camera && !layer.depth ? texY - Math.floor(texY) : 0;
          const next = blend ? Math.min(ty + 1, layer.height - 1) : ty;
          const kind = Math.max(layer.rows[ty], layer.rows[next]);
          if (!kind) continue;
          if (kind !== 1 && capAlpha === undefined) uniform = false;
          strips.push({ layer, offset: ty * layer.width, nextOffset: next * layer.width, blend, opacity, capAlpha });
        }
        let colorReady = false, red = 0, green = 0, blue = 0;
        for (let col = visible; col < end; col++) {
          const i = row * width + col;
          if (!mask[i]) continue;
          const wx = x + (col + 0.5) * step;
          const sx = wx - frameLeft;
          if (camera && (sx < 0 || sx >= viewWidth)) continue;
          if (!colorReady) {
            let r = baseR, g = baseG, b = baseB;
            for (const { layer, offset, nextOffset, blend, opacity: strength, capAlpha } of strips) {
              const column = layer.columns[col], texel = offset + column, next = nextOffset + column;
              // Interpolate only the atmospheric sheets, in premultiplied
              // color. The mountain and cloud silhouettes retain their pixels.
              const a = (capAlpha ?? layer.alpha[texel]) * (1 - blend) * strength / 255;
              const bWeight = blend ? layer.alpha[next] * blend * strength / 255 : 0;
              const opacity = a + bWeight;
              if (layer.rgba) {
                const source = layer.rgba;
                r = r * (1 - opacity) + layer.color[0] / 255 * (source[texel * 4] * a + source[next * 4] * bWeight);
                g = g * (1 - opacity) + layer.color[1] / 255 * (source[texel * 4 + 1] * a + source[next * 4 + 1] * bWeight);
                b = b * (1 - opacity) + layer.color[2] / 255 * (source[texel * 4 + 2] * a + source[next * 4 + 2] * bWeight);
              } else {
                r += (layer.color[0] - r) * opacity;
                g += (layer.color[1] - g) * opacity;
                b += (layer.color[2] - b) * opacity;
              }
            }
            red = r + (fogColor - r) * fog;
            green = g + (fogColor - g) * fog;
            blue = b + (fogColor - b) * fog;
            colorReady = uniform;
          }
          rgba[i * 4] = red;
          rgba[i * 4 + 1] = green;
          rgba[i * 4 + 2] = blue;
          rgba[i * 4 + 3] = mask[i];
          // A uniform strip has one exact clamped RGB triple. Reuse its
          // native word over opaque spans, preserving fractional coverage.
          if (uniform && !camera && end - col > 8) {
            const last = row * width + end;
            rgba[i * 4 + 3] = 255;
            const opaque = packed[i];
            rgba[i * 4 + 3] = mask[i];
            for (let j = i + 1; j < last; ++j) {
              const alpha = mask[j];
              if (!alpha) continue;
              packed[j] = opaque;
              if (alpha !== 255) rgba[j * 4 + 3] = alpha;
            }
            break;
          }
        }
      }
    }
    const upperRows = camera ? 0 : clamp(Math.ceil((-1024 - y) / step - 0.5), 0, height);
    if (upperRows) paintRows(0, width, panoramaCamera.y, 0, upperRows);
    for (let first = 0; upperRows < height && first < width;) {
      const elevation = surface ? surface.heights[first] : view.y;
      let end = width;
      if (surface) {
        end = first + 1;
        while (end < width && surface.heights[end] === elevation) end++;
      }
      paintRows(first, end, elevation, upperRows, height);
      first = end;
    }
    return rgba;
  };
}
