declare const OpenSeadragon: any;

export type NavigationSurface = { x: number; y: number; width: number; height: number };

export function oneToOnePixels() {
  return globalThis.devicePixelRatio === 1 && typeof OpenSeadragon !== 'undefined' && OpenSeadragon.pixelDensityRatio === 1;
}

/** Keep the full camera in device pixels. Present only the part containing
 * artwork and a small raster margin, rounded out to reduce reallocations on
 * fractional pans. Return undefined when a full-sized target costs about
 * the same or there is no visible area to project. */
export function fitSurface(width: number, height: number, left: number, top: number, right: number, bottom: number,
  margin: number): NavigationSurface | undefined {
  const l = Math.max(0, Math.floor(left) - margin), t = Math.max(0, Math.floor(top) - margin);
  const r = Math.min(width, Math.ceil(right) + margin), b = Math.min(height, Math.ceil(bottom) + margin);
  if (!(l < r && t < b)) return;
  const w = Math.min(width, Math.ceil((r - l) / 64) * 64);
  const h = Math.min(height, Math.ceil((b - t) / 64) * 64);
  if (w * h > width * height * .85) return;
  const x = Math.max(0, Math.min(width - w, Math.floor((l + r - w) / 2)));
  const y = Math.max(0, Math.min(height - h, Math.floor((t + b - h) / 2)));
  return { x, y, width: w, height: h };
}

export function placeSurface(canvas: HTMLCanvasElement, area?: NavigationSurface) {
  const style = canvas.style;
  style.width = area ? area.width + 'px' : '100%';
  style.height = area ? area.height + 'px' : '100%';
  style.transform = area ? `translate(${area.x}px,${area.y}px)` : '';
}
