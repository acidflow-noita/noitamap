import { DEFAULT_LIGHTING, lightAt } from '../portals/suns/runtime/noita-lighting.mjs';
import type { MaterialAtlas } from './terrain-material-atlas';
import movement from './material-movement.json';

// Neutral direct light for a revealed area. Use the game's transfer curve
// once on upload, without adding a lighting pass to every terrain draw.
const gain = lightAt(0, 0, { ...DEFAULT_LIGHTING, worldLight: [1, 1, 1] });
const lit = Uint8Array.from({ length: 256 }, (_, i) => Math.min(255, Math.round(i * gain)));
const LOOSE = 1, STATIC = 2;

// Movement is indexed by material ID + 1. Classes 3 and 4 settle as powder or liquid.
function usageOf(offset: number) {
  const phase = movement[(offset >> 2) + 1];
  return phase === 3 || phase === 4 ? LOOSE : STATIC;
}

// Only upload the affected rectangles. Keep the source unlit for material
// probes, scene sampling and CPU bakes. The color table is a private copy.
export function uploadMaterialLight(gl: WebGL2RenderingContext, texture: WebGLTexture,
  atlas: MaterialAtlas, colors: Uint16Array) {
  const usage = new Uint8Array(256);
  for (let i = 0; i < colors.length; i += 4) usage[colors[i] & 255] |= usageOf(i);
  for (let i = 0; i < colors.length; i += 4) {
    const entry = colors[i] & 255;
    if ((entry ? usage[entry] : usageOf(i)) !== LOOSE) continue;
    for (let c = 1; c < 4; c++) colors[i + c] = lit[colors[i + c]];
  }

  gl.bindTexture(gl.TEXTURE_2D, texture);
  const { width, data, meta } = atlas;
  for (let entry = 1; entry <= atlas.entryCount; entry++) {
    // Never light a texture shared with a wall.
    if (usage[entry] !== LOOSE) continue;
    const m = (entry - 1) * 4, x = meta[m], y = meta[m + 1], w = meta[m + 2], h = meta[m + 3];
    const patch = new Uint8Array(w * h * 4);
    let at = 0;
    for (let row = y; row < y + h; row++) {
      const start = (row * width + x) * 4;
      for (let i = start; i < start + w * 4; i += 4) {
        patch[at++] = lit[data[i]];
        patch[at++] = lit[data[i + 1]];
        patch[at++] = lit[data[i + 2]];
        patch[at++] = data[i + 3];
      }
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, patch);
  }
}
