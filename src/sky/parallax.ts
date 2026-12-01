import type { StartingSky } from './start-state';

// Gameplay pixels from data/magic_numbers.xml. Mapcap enlarges this viewport
// for terrain capture, which makes the screen-space sunset repeat.
const gameView = { width: 427, height: 242 };
// The world-fixed panorama uses the opening viewpoint as its projection
// plane. A gameplay observation moves the origin and keeps the ordinary viewport.
const opening = { x: 227, y: -85 };
const parallaxY = 50;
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
/** World-space center of Noita's ordinary gameplay camera. */
export interface SkyCamera { x: number; y: number }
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

// 0x888c80 sets the draw order and depth divisors. 0x889cb0 draws into the
// current camera's viewport. Register the sky planes at native texel density
// when unrolling a still panorama. Taking the center ray at every world
// pixel magnifies a mountain texel by its parallax divisor (25).
export function createSkyPainter(art: SkyArt, state: StartingSky) {
  const colors = sampleSkyPalette(art.palette, state.time);
  // Gameplay (0x6f214c) passes one cloud-height target to both layers.
  // The still uses their settled height. During play, separately initialized
  // cloud banks approach that target by 1/600 of the difference per update.
  // The fixed draw list at 0x888c80 interleaves the three storm sheets with
  // the mountains. Cloud cover changes the opacity and height of those sheets.
  const stack = [[1, 0, 0], [2, 0, 0], [3, 50, state.cloudLayer1Y], [10, 45, 0],
    [7, 40, 42.74], [4, 30, state.cloudLayer1Y], [9, 35, 0],
    [6, 25, 39.49], [5, 25, 39.49], [8, 20, 0]];
  const sprites = stack.flatMap(([id, depth, offsetY]) => {
    const sprite = art.sprites.get(id);
    return sprite ? [{ ...sprite, id, depth, offsetY, color: colors[id], rows: classifySpriteRows(sprite) }] : [];
  });
  const night = clamp((0.55 - Math.abs(state.time - 0.57) - 0.4) * 10, 0, 1);
  const fogColor = 255 * (0.7 - 0.5 * night); // post_final.frag background fog
  return function paint({ x, y, width, height, step }: SkyRect, mask: Uint8Array,
    camera?: SkyCamera, atmosphere: SkyAtmosphere = {}) {
    if (mask.length !== width * height) throw new Error('Wrong sky mask dimensions');
    const rgba = new Uint8ClampedArray(width * height * 4);
    const { width: viewWidth, height: viewHeight } = gameView;
    const frameLeft = (camera?.x ?? opening.x) - viewWidth / 2;
    const frameTop = (camera?.y ?? opening.y) - viewHeight / 2;
    const clouds = clamp(atmosphere.clouds ?? state.clouds, 0, 1);
    const fog = clamp(atmosphere.fog ?? state.fog, 0, 1);
    const stormY = 130 - 90 * clouds;
    const layers = sprites.flatMap(layer => {
      let opacity = 1;
      if (layer.id === 1) opacity = state.noGradient ? atmosphere.gradientAlpha ?? 0 : 0;
      if (layer.id === 2) opacity = atmosphere.sunsetAlpha ?? 1;
      if (layer.id >= 8) opacity = clouds * 0.6;
      if (opacity < 1 / 255) return [];
      // Native sends the vertex color (including alpha) as packed bytes.
      const columns = new Uint32Array(width);
      const shift = layer.depth ? frameLeft / layer.depth : 0;
      for (let col = 0; col < width; col++) {
        const sx = x + (col + 0.5) * step - frameLeft;
        const tx = Math.floor(sx + shift) % layer.width;
        columns[col] = tx < 0 ? tx + layer.width : tx;
      }
      return [{ ...layer, columns, opacity: Math.trunc(clamp(opacity, 0, 1) * 255) / 255 }];
    });
    for (let row = 0; row < height; row++) {
      const wy = y + (row + 0.5) * step;
      const frameY = wy - frameTop;
      if (camera && (frameY < 0 || frameY >= viewHeight)) continue;
      // A screen-aligned layer has only one gameplay frame of vertical
      // information. Outside it, use the ray at the upper/lower edge of a
      // virtual camera that can see this point; never repeat the sunset.
      const sy = camera ? frameY : clamp(frameY, 0.5, viewHeight - 0.5);
      const cameraTop = wy - sy;
      // The shader reads the unclamped UV of the 16px white base texture.
      const mix = state.noGradient ? 1 : clamp(sy / 16 * 0.15, 0, 1.4) - 0.05;
      const baseR = colors[0][0] * (0.5 + 0.5 * mix);
      const baseG = colors[0][1] * (0.55 + 0.45 * mix);
      const baseB = colors[0][2] * (0.7 + 0.3 * mix);
      const strips = layers.flatMap(layer => {
        let v = sy;
        if (layer.depth) {
          const storm = layer.id >= 8;
          const top = -cameraTop / layer.depth - (storm ? stormY : layer.offsetY) - parallaxY;
          const localY = frameY - (storm ? Math.min(0, top) : Math.max(viewHeight - layer.height, top));
          const extent = storm ? layer.height : viewWidth;
          // 0x888420 offsets only the top UV by one texel for scenery quads.
          v = 1 + localY * (1 - 1 / extent);
          if (camera) {
            if (localY < 0 || localY >= extent) return [];
          } else {
            // A panorama continues on the source plane beyond a camera frame.
            // Each storm cap has a transparent gutter, then a solid first row.
            // The mountain foot and cloud base have their own authored edge.
            // Extending an arbitrary screen row would repeat mountain tips.
            v = clamp(v, storm ? 1 : 0, layer.height - 1);
          }
        }
        const ty = Math.floor(v) % layer.height;
        const kind = layer.rows[ty];
        return kind ? [{ layer, offset: ty * layer.width, uniform: kind === 1 }] : [];
      });
      const uniform = strips.every(strip => strip.uniform);
      let colorReady = false, red = 0, green = 0, blue = 0;
      for (let col = 0; col < width; col++) {
        const i = row * width + col;
        if (!mask[i]) continue;
        const wx = x + (col + 0.5) * step;
        const sx = wx - frameLeft;
        if (camera && (sx < 0 || sx >= viewWidth)) continue;
        if (!colorReady) {
          let r = baseR, g = baseG, b = baseB;
          for (const { layer, offset } of strips) {
            const texel = offset + layer.columns[col];
            const a = layer.alpha[texel] * layer.opacity / 255;
            if (layer.rgba) {
              r += (layer.rgba[texel * 4] * layer.color[0] / 255 - r) * a;
              g += (layer.rgba[texel * 4 + 1] * layer.color[1] / 255 - g) * a;
              b += (layer.rgba[texel * 4 + 2] * layer.color[2] / 255 - b) * a;
            } else {
              r += (layer.color[0] - r) * a;
              g += (layer.color[1] - g) * a;
              b += (layer.color[2] - b) * a;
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
      }
    }
    return rgba;
  };
}
