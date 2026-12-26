type Matrix = [number, number, number, number, number, number];
export type Plan = { width: number; height: number; matrix: Matrix };
export type Request = { view: Plan; world?: Plan };

export function planFor(m: DOMMatrix, width: number, height: number, screen: { width: number; height: number }, share: boolean): Request | undefined {
  const { a, b, c, d, e, f } = m;
  const ax = a * width, by = b * width, cx = c * height, dy = d * height;
  const left = Math.floor(e + Math.min(0, ax) + Math.min(0, cx)) - 1;
  const top = Math.floor(f + Math.min(0, by) + Math.min(0, dy)) - 1;
  const w = Math.ceil(e + Math.max(0, ax) + Math.max(0, cx)) + 1 - left;
  const h = Math.ceil(f + Math.max(0, by) + Math.max(0, dy)) + 1 - top;
  const wholeWorld = w <= 4096 && h <= 4096 && w * h <= 6 * 1024 * 1024;
  if (!wholeWorld && Math.hypot(a, b) >= 0.5) return;
  // Firefox rounds tiny antialiased sprites differently after even an integer
  // translation. The settled image must use the original device coordinates.
  const vw = Math.min(screen.width, w + left), vh = Math.min(screen.height, h + top);
  if (vw <= Math.max(0, left) || vh <= Math.max(0, top) || vw * vh > 16 * 1024 * 1024) return;
  // A fully zoomed-out camera can hold every sprite in its original device
  // coordinates, including the extra rows just below the screen. One exact
  // bitmap then also covers a pan. Never translate a settled Firefox draw.
  const expanded = (w + left) * (h + top);
  // At 4K the exact visible bitmap can already exceed six megapixels.
  // Let a small extension cover the world in one pass, still within one
  // screen and the combined area of the two original rasters. Keep the
  // ordinary world-size and low-resolution limits.
  const sharedLimit = Math.max(6 * 1024 * 1024, Math.min(8 * 1024 * 1024, screen.width * screen.height));
  if (share && wholeWorld && left >= 0 && top >= 0 && w + left <= 4096 && h + top <= 4096 &&
      expanded <= Math.min(sharedLimit, vw * vh + w * h)) {
    const view: Plan = { width: w + left, height: h + top, matrix: [a, b, c, d, e, f] };
    return { view, world: view };
  }
  return { view: { width: vw, height: vh, matrix: [a, b, c, d, e, f] },
    world: wholeWorld ? { width: w, height: h, matrix: [a, b, c, d, e - left, f - top] } : undefined };
}
