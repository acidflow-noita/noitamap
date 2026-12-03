import palette from './scene-liquid-palette.json';
import type { ScenePixels } from './terrain-scenes';

const flatLiquidAlphas = new Map(palette.flat as [number, number][]);

export function tintSceneCell(pixels: Uint8Array | Uint8ClampedArray, offset: number,
  art: Uint8Array | Uint8ClampedArray, source: number, alpha: number) {
  for (let c = 0; c < 3; c++)
    pixels[offset + c] = Math.floor((art[source + c] * alpha + pixels[offset + c] * (255 - alpha) + 127) / 255);
}

/** Paint colors_filename into liquid cells once. Keep decoration over air,
 * solid cells, and pixels outside the material image for the visual layer. */
export function applyFlatLiquidArt(raw: ScenePixels, flat: Uint8Array | Uint8ClampedArray,
  art: ScenePixels | null, variant: string | undefined) {
  let alphas = flatLiquidAlphas;
  // Follow chained fill replacements in the same order as the recolor pass.
  for (const part of (variant || '').split('&').reverse()) {
    const pair = /^([0-9a-f]+)=([0-9a-f]+)$/i.exec(part);
    if (!pair) continue;
    if (alphas === flatLiquidAlphas) alphas = new Map(flatLiquidAlphas);
    const from = parseInt(pair[1], 16) & 0xffffff, to = parseInt(pair[2], 16) & 0xffffff;
    const alpha = alphas.get(to);
    if (alpha === undefined) alphas.delete(from);
    else alphas.set(from, alpha);
  }
  for (let y = 0; y < raw.height; y++) {
    for (let x = 0; x < raw.width; x++) {
      const i = (y * raw.width + x) * 4;
      if (!raw.data[i + 3] || !flat[i + 3]) continue;
      const rgb = raw.data[i] << 16 | raw.data[i + 1] << 8 | raw.data[i + 2];
      const opacity = alphas.get(rgb);
      if (opacity === undefined) continue;
      flat[i + 3] = opacity;
      if (!art || x >= art.width || y >= art.height) continue;
      const j = (y * art.width + x) * 4, a = art.data[j + 3];
      if (!a) continue;
      tintSceneCell(flat, i, art.data, j, a);
      art.data[j + 3] = 0;
    }
  }
}
