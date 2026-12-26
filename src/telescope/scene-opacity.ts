import { opacityBits, transparentMarker, type MarkerOpacity } from './marker-opacity';

const masks = new WeakMap<ImageBitmap, MarkerOpacity | null>();
const limit = 64;

// The native drawImage(bitmap, x, y) path can use a different sampler
// from the atlas crop used by markers. Check it once per software frame.
function nativeSampler() {
  const src = new OffscreenCanvas(16, 16).getContext('2d', { willReadFrequently: true });
  const dst = new OffscreenCanvas(5, 1).getContext('2d', { willReadFrequently: true });
  if (!src || !dst) return false;
  src.fillRect(2, 2, 12, 12);
  const bitmap = src.canvas.transferToImageBitmap();
  try {
    dst.imageSmoothingEnabled = false;
    dst.scale(1 / 64, 1 / 64);
    dst.drawImage(bitmap, 24, 24);
    dst.drawImage(bitmap, 104, 24);
    dst.drawImage(bitmap, 136, 24);
    dst.drawImage(bitmap, 216, 40);
    dst.drawImage(bitmap, 280, 8);
    const { data } = dst.getImageData(0, 0, 5, 1);
    return !!data[3] && !(data[7] || data[11] || data[15] || data[19]) && !dst.isContextLost?.();
  } finally { bitmap.close(); }
}

/** A few dozen tiny, immutable decorations account for most overview
 * draw calls. Keep alpha bits only while their original image lives.
 * Ask the same conservative nearest-sample test used by markers before
 * skipping a draw. Unsupported paths and uncertain samples draw normally. */
export function transparentScene(m: DOMMatrix) {
  if (m.b || m.c || !(m.a >= 1 / 512 && m.a <= 1 / 16 && m.d >= 1 / 512 && m.d <= 1 / 16)) return;
  try { if (!nativeSampler()) return; }
  catch { return; }
  const matrix = [m.a, m.b, m.c, m.d, m.e, m.f];
  const checks = new Map<ImageBitmap, ReturnType<typeof transparentMarker>>();
  let ctx: OffscreenCanvasRenderingContext2D | undefined;
  let budget = 64;
  return (bitmap: ImageBitmap, x: number, y: number) => {
    const { width, height } = bitmap;
    if (!width || !height || width > limit || height > limit || width * m.a > 1 || height * m.d > 1) return false;
    let test = checks.get(bitmap);
    if (!test && !checks.has(bitmap)) {
      let mask = masks.get(bitmap);
      if (mask === undefined && budget > 0) {
        --budget;
        try {
          ctx ??= new OffscreenCanvas(limit, limit).getContext('2d', { willReadFrequently: true }) ?? undefined;
          if (!ctx || ctx.isContextLost?.()) return false;
          ctx.clearRect(0, 0, width, height);
          ctx.drawImage(bitmap, 0, 0);
          const { data } = ctx.getImageData(0, 0, width, height);
          if (ctx.isContextLost?.()) return false;
          mask = opacityBits(data, width, height);
          masks.set(bitmap, mask);
        } catch { masks.set(bitmap, null); }
      }
      test = transparentMarker(mask ?? undefined, matrix);
      checks.set(bitmap, test);
    }
    return test?.(0, 0, width, height, x, y) ?? false;
  };
}
