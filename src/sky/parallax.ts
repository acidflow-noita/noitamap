import type { StartingSky } from './start-state';

// Regular game's spawn and default 16:9 virtual viewport (magic_numbers.xml).
// Freeze the camera here and extend the panorama in map pixels. Weather and
// the horizon stay in world space when the user pans, resizes or opens a link.
const spawn = { x: 227, y: -85 }, view = { width: 427, height: 242 };
const parallaxY = 50;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(x, hi));

export interface SkySprite { width: number; height: number; alpha: Uint8Array }
export type Palette = readonly (readonly number[])[];
export interface SkyArt {
  palette: Uint8Array;
  sprites: ReadonlyMap<number, SkySprite>;
}
export interface SkyRect { x: number; y: number; width: number; height: number; step: number }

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
  [2,'parallax_sunset_line'], [3,'parallax_clounds_01'], [4,'parallax_clounds_02'],
  [5,'parallax_mountains_layer_01'], [6,'parallax_mountains_layer_02'], [7,'parallax_mountains_02'],
  [8,'storm_clouds_01'], [9,'storm_clouds_02'], [10,'storm_clouds_03'],
] as const;

// Native layer order and divisors from 0x888c80, draw origins at 0x889cb0.
// Source sprites are white alpha masks tinted by the time-of-day lookup.
// Above the game's visible frame, extend the sky without repeating vertically.
export function createSkyPainter(art: SkyArt, state: StartingSky) {
  const colors = sampleSkyPalette(art.palette, state.time);
  const stormY = 130 + (40 - 130) * state.clouds;
  const stormAlpha = state.clouds * 0.6;
  const stack = [
    [2, 1, 0, 1], [3, 50, state.cloudLayer1Y, 1], [10, 45, stormY, stormAlpha],
    [7, 40, 42.74, 1], [4, 30, state.cloudLayer2Y, 1], [9, 35, stormY, stormAlpha],
    [6, 25, 39.49, 1], [5, 25, 39.49, 1], [8, 20, stormY, stormAlpha],
  ];
  const frameLeft = spawn.x - view.width / 2, frameTop = spawn.y - view.height / 2;
  const layers = stack.filter(([id, , , opacity]) => opacity >= 1 / 255 && art.sprites.has(id))
    .map(([id, depth, offsetY, opacity]) => {
      const sprite = art.sprites.get(id)!;
      const storm = id >= 8;
      // The sunset strip is mapped across the screen's virtual-width square.
      // Ordinary layers extend to the screen bottom. Storms end at their
      // texture's bottom and the renderer clamps their top to the viewport.
      const top = id === 2 ? 0 : storm
        ? Math.min(0, -spawn.y / depth - offsetY - parallaxY)
        : Math.max(view.height - sprite.height, -spawn.y / depth - offsetY - parallaxY);
      return {
        ...sprite, color: colors[id], opacity, left: frameLeft - (id === 2 ? 0 : spawn.x / depth),
        top: frameTop + top, storm,
      };
    });
  const night = clamp((0.55 - Math.abs(state.time - 0.57) - 0.4) * 10, 0, 1);
  const fogColor = 255 * (0.7 - 0.5 * night); // post_final.frag background fog
  const fog = clamp(state.fog, 0, 1);
  return function paint({ x, y, width, height, step }: SkyRect, mask: Uint8Array) {
    if (mask.length !== width * height) throw new Error('Wrong sky mask dimensions');
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      const wy = y + (row + 0.5) * step;
      // sky_gradient.frag receives repeating texture coordinates in units of
      // the 16px white background. Freeze outside the reference frame.
      const mix = state.noGradient ? 1 : clamp((wy - frameTop) / 16 * 0.15, 0, 1.4) - 0.05;
      const baseR = colors[0][0] * (0.5 + 0.5 * mix);
      const baseG = colors[0][1] * (0.55 + 0.45 * mix);
      const baseB = colors[0][2] * (0.7 + 0.3 * mix);
      const strips = layers.flatMap(layer => {
        // Each storm texture has a one-pixel transparent gutter above its
        // opaque cloud bank. The game never shows that upper edge at spawn.
        // Continue the first visible row above it for the tall map view.
        // In low basins, continue the foot of the mountains down to terrain.
        const rawY = Math.floor(wy - layer.top);
        const ty = layer.storm ? Math.max(1, rawY) : Math.min(layer.height - 1, rawY);
        return ty < 0 || ty >= layer.height ? [] : [{ layer, offset: ty * layer.width }];
      });
      for (let col = 0; col < width; col++) {
        const i = row * width + col;
        if (!mask[i]) continue;
        const wx = x + (col + 0.5) * step;
        let r = baseR, g = baseG, b = baseB;
        for (const { layer, offset } of strips) {
          let tx = Math.floor(wx - layer.left) % layer.width;
          if (tx < 0) tx += layer.width;
          const a = layer.alpha[offset + tx] * layer.opacity / 255;
          r += (layer.color[0] - r) * a;
          g += (layer.color[1] - g) * a;
          b += (layer.color[2] - b) * a;
        }
        rgba[i * 4] = r + (fogColor - r) * fog;
        rgba[i * 4 + 1] = g + (fogColor - g) * fog;
        rgba[i * 4 + 2] = b + (fogColor - b) * fog;
        rgba[i * 4 + 3] = mask[i];
      }
    }
    return rgba;
  };
}
