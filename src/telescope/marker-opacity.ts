/** Nearest-neighbour CPU Canvas still draws fractional coverage outside a
 * sprite's bounds. At overview scale the sampled texel is often a transparent
 * edge of the source crop. Never discard a draw just for missing a pixel centre. */
export interface MarkerOpacity {
  width: number;
  height: number;
  bits: Uint32Array;
}

// Some Canvas backends sample outside the requested atlas crop or prefilter
// tiny images. Require a visible centre and transparent samples on all four
// edges of a crop surrounded by opaque pixels before using the fast path.
function samplesCropEdges() {
  const source = new OffscreenCanvas(18, 18);
  const src = source.getContext('2d', { willReadFrequently: true });
  const dst = new OffscreenCanvas(5, 1).getContext('2d', { willReadFrequently: true });
  if (!src || !dst) return false;
  src.fillRect(0, 0, 18, 18);
  src.clearRect(1, 1, 16, 16);
  src.fillRect(3, 3, 12, 12);
  dst.imageSmoothingEnabled = false;
  dst.scale(1 / 64, 1 / 64);
  const draw = (x: number, y: number) => dst.drawImage(source, 1, 1, 16, 16, x, y, 16, 16);
  draw(24, 24);
  draw(64 + 40, 24);
  draw(128 + 8, 24);
  draw(192 + 24, 40);
  draw(256 + 24, 8);
  const data = dst.getImageData(0, 0, 5, 1).data;
  return !!data[3] && !(data[7] || data[11] || data[15] || data[19]);
}

/** Keep one bit per source pixel for the lifetime of the immutable sheet.
 * Read once. Firefox can copy the entire surface on every partial read. */
export function opacityBits(data: Uint8ClampedArray, width: number, height: number): MarkerOpacity {
  const bits = new Uint32Array(Math.ceil(width * height / 32));
  for (let j = 3, i = 0; j < data.length; j += 4, i++) {
    if (data[j]) bits[i >>> 5] |= 1 << (i & 31);
  }
  return { width, height, bits };
}

export function markerOpacity(sheet: ImageBitmap | OffscreenCanvas): MarkerOpacity | undefined {
  const { width, height } = sheet;
  if (!('getContext' in sheet) || !width || !height || width * height > 4 * 1024 * 1024) return;
  try {
    const ctx = sheet.getContext('2d', { willReadFrequently: true });
    if (!ctx || !samplesCropEdges()) return;
    const { data } = ctx.getImageData(0, 0, width, height);
    if (!ctx.isContextLost?.()) return opacityBits(data, width, height);
  } catch { /* Unreadable or lost surfaces use the ordinary draw path. */ }
}

// Expand both the device footprint and the range of possible texels. Include
// an extra source texel on each side after clamping to the crop. Restrict
// magnitudes so float32 transform rounding stays well within the guard.
const guard = 1 / 32;
function first(delta: number, scale: number, size: number) {
  return Math.max(0, Math.min(size - 1, Math.floor((delta - guard) / scale)) - 1);
}
function last(delta: number, scale: number, size: number) {
  return Math.min(size - 1, Math.max(0, Math.floor((delta + guard) / scale)) + 1);
}

export function transparentMarker(mask: MarkerOpacity | undefined, matrix: readonly number[]) {
  if (!mask) return;
  const [a, b, c, d, e, f] = matrix;
  if (b !== 0 || c !== 0 || !(a >= 1 / 512 && a <= 1 / 8 && d >= 1 / 512 && d <= 1 / 8) ||
      !(Math.abs(e) <= 32768 && Math.abs(f) <= 32768)) return;
  const { width, height, bits } = mask;
  return (sx: number, sy: number, w: number, h: number, x: number, y: number) => {
    const dw = w * a, dh = h * d;
    if (dw > 1 || dh > 1 || !(Math.abs(x) <= 262144 && Math.abs(y) <= 262144) ||
        !Number.isInteger(sx) || !Number.isInteger(sy) || !Number.isInteger(w) || !Number.isInteger(h) ||
        sx < 0 || sy < 0 || w < 1 || h < 1 || sx + w > width || sy + h > height) return false;
    const px = x * a + e, py = y * d + f;
    const endX = Math.floor(px + dw + guard), endY = Math.floor(py + dh + guard);
    for (let u = Math.floor(px - guard); u <= endX; u++) {
      const dx = u + .5 - px;
      const left = sx + first(dx, a, w), right = sx + last(dx, a, w);
      for (let v = Math.floor(py - guard); v <= endY; v++) {
        const dy = v + .5 - py;
        // All potentially interior samples, including boundary ties, must
        // go through the browser's exact rasterizer.
        if (dx >= -guard && dx <= dw + guard && dy >= -guard && dy <= dh + guard) return false;
        const top = sy + first(dy, d, h), bottom = sy + last(dy, d, h);
        for (let row = top; row <= bottom; row++) {
          const end = row * width + right;
          for (let i = row * width + left; i <= end; i++) {
            if (bits[i >>> 5] & (1 << (i & 31))) return false;
          }
        }
      }
    }
    return true;
  };
}
