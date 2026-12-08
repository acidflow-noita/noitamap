export function paintMarkerSprite(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  sheet: HTMLImageElement | ImageBitmap, sx: number, sy: number, w: number, h: number,
  x: number, y: number, dw: number, dh: number, rotated: boolean) {
  if (rotated) {
    context.save();
    context.translate(x + dw / 2, y + dh / 2);
    context.rotate(-Math.PI / 2);
    context.drawImage(sheet, sx, sy, w, h, -dw / 2, -dh / 2, dw, dh);
    context.restore();
  } else context.drawImage(sheet, sx, sy, w, h, x, y, dw, dh);
}
