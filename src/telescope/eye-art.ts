import { glyphs, messages } from 'virtual:noitamap-eye-art';

/** Native glyphs have 12 pixels of horizontal pitch. The two neighboring
 * rows share their last and first scanline. Only opaque pixels write. */
export function eyePixels(code: string) {
  const lines = messages[code];
  if (!Array.isArray(lines)) return;
  const width = 473, height = lines.length * 6 + 1;
  const data = new Uint8ClampedArray(width * height * 4);
  for (const [row, line] of lines.entries()) {
    const start = row * 6 * width + (row % 2) * 6;
    for (let col = 0; col < line.length; ++col) {
      for (const p of glyphs[Number(line[col])]) {
        const offset = (start + col * 12 + Math.floor(p / 11) * width + p % 11) * 4;
        // Native RGBA word 0xff0a0b0d, least significant byte first.
        data[offset] = 13;
        data[offset + 1] = 11;
        data[offset + 2] = 10;
        data[offset + 3] = 255;
      }
    }
  }
  return { data, width, height };
}

export function eyeCanvas(code: string, label: string) {
  const pixels = eyePixels(code);
  if (!pixels) return;
  const canvas = document.createElement('canvas');
  canvas.width = pixels.width;
  canvas.height = pixels.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.putImageData(new ImageData(pixels.data, pixels.width, pixels.height), 0, 0);
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', label);
  canvas.style.imageRendering = 'pixelated';
  return canvas;
}
