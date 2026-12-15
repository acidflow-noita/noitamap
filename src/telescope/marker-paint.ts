/** The overview worker can sample the same sheet tens of thousands of times.
 * WebKit can read back the ImageBitmap on every crop. Make one CPU-backed
 * copy before drawing any sprites, then release the worker's bitmap handle. */
export function prepareMarkerSurface(bitmap: ImageBitmap): ImageBitmap | OffscreenCanvas {
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return bitmap;
    context.imageSmoothingEnabled = false;
    context.drawImage(bitmap, 0, 0);
    if (context.isContextLost?.()) return bitmap;
    bitmap.close();
    return canvas;
  } catch {
    // The original is still usable if the extra allocation failed.
    return bitmap;
  }
}

export function paintMarkerSprite(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  sheet: HTMLImageElement | ImageBitmap | OffscreenCanvas, sx: number, sy: number, w: number, h: number,
  x: number, y: number, dw: number, dh: number, rotated: boolean) {
  if (rotated) {
    context.save();
    context.translate(x + dw / 2, y + dh / 2);
    context.rotate(-Math.PI / 2);
    context.drawImage(sheet, sx, sy, w, h, -dw / 2, -dh / 2, dw, dh);
    context.restore();
  } else context.drawImage(sheet, sx, sy, w, h, x, y, dw, dh);
}
