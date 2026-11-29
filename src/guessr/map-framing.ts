import type { Bounds, Point } from "./rules";
import { intersection } from './clue-camera';
import { ANSWER_PIN_HEIGHT, GUESS_PIN_HEIGHT, HIGHLIGHT_PIN_HEIGHT } from './map-pin';

export const RESULT_PIN_PADDING_Y = Math.max(GUESS_PIN_HEIGHT, HIGHLIGHT_PIN_HEIGHT, ANSWER_PIN_HEIGHT / 2) + 6;
const RESULT_PIN_PADDING_X = Math.max(HIGHLIGHT_PIN_HEIGHT / 2, ANSWER_PIN_HEIGHT / 2) + 8;

/** Fill the panel on entry, or contain the entire world when explicitly asked. */
export function frameMap(
  bounds: Bounds,
  width: number,
  height: number,
  fit: 'fill' | 'contain' = 'fill',
): Bounds {
  if (!(width > 0 && height > 0) || !Number.isFinite(width / height))
    return { ...bounds };
  const aspect = width / height;
  const w = fit === 'contain' ? Math.max(bounds.width, bounds.height * aspect)
    : Math.min(bounds.width, bounds.height * aspect);
  const h = w / aspect;
  return {
    x: bounds.x + (bounds.width - w) / 2,
    y: bounds.y + (bounds.height - h) / 2,
    width: w,
    height: h,
  };
}

/** Keep the view on terrain, centering the world on axes where the whole map fits. */
export function constrainMapView(view: Bounds, world: Bounds): Bounds {
  const origin = (start: number, size: number, min: number, extent: number) =>
    size >= extent ? min + (extent - size) / 2 : Math.max(min, Math.min(min + extent - size, start));
  return { ...view, x: origin(view.x, view.width, world.x, world.width), y: origin(view.y, view.height, world.y, world.height) };
}

/** Fit the terrain the player saw into the current replay frame. A recorded
 * full-world view can include wide empty margins from the original screen. */
export function frameReplayMap(recorded: Bounds, world: Bounds, width: number, height: number, pin?: Point): Bounds {
  if (!(width > 0 && height > 0)) return { ...recorded };
  const terrain = intersection(recorded, world) ?? world;
  const framed = constrainMapView(frameMap(terrain, width, height, 'contain'), world);
  if (!pin) return framed;
  // A timeout submits the existing pin even if the player has since panned away.
  // Keep their zoom and move only far enough to show the whole marker.
  const padX = Math.min(width / 2, RESULT_PIN_PADDING_X) * framed.width / width;
  const padY = Math.min(height / 2, RESULT_PIN_PADDING_Y) * framed.height / height;
  return { ...framed, x: Math.max(pin.x - framed.width + padX, Math.min(pin.x - padX, framed.x)),
    y: Math.max(pin.y - framed.height + padY, Math.min(pin.y - padY, framed.y)) };
}

/** Keep the pins visible and prefer captured terrain for the surrounding context. */
export function frameMarkers(
  points: readonly Point[],
  width: number,
  height: number,
  bounds?: Bounds,
): Bounds {
  if (
    !points.length ||
    points.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))
  )
    throw new Error("Result markers must be finite points.");
  const left = Math.min(...points.map((p) => p.x)),
    right = Math.max(...points.map((p) => p.x));
  const top = Math.min(...points.map((p) => p.y)),
    bottom = Math.max(...points.map((p) => p.y));
  const aspect =
    width > 0 && height > 0 && Number.isFinite(width / height)
      ? width / height
      : 1;
  let w = Math.max(1024, (right - left) * 1.4),
    h = Math.max(1024, (bottom - top) * 1.4);
  if (w / h < aspect) w = h * aspect;
  else h = w / aspect;
  // Pins extend above their tips; the solution target extends around its centre.
  if (width > RESULT_PIN_PADDING_X * 2 && height > RESULT_PIN_PADDING_Y * 2) {
    const context = Math.max(w / width, h / height);
    const fill = bounds ? Math.min(bounds.width / width, bounds.height / height) : context;
    const unit = Math.max(Math.min(context, fill),
      (right - left) / (width - 2 * RESULT_PIN_PADDING_X), (bottom - top) / (height - 2 * RESULT_PIN_PADDING_Y));
    w = unit * width; h = unit * height;
    if (bounds) {
      const origin = (first: number, last: number, size: number, start: number, extent: number, inset: number) => {
        const centered = (first + last - size) / 2;
        const terrain = size <= extent ? Math.max(start, Math.min(start + extent - size, centered)) : start + (extent - size) / 2;
        return Math.max(last + inset - size, Math.min(first - inset, terrain));
      };
      return {
        x: origin(left, right, w, bounds.x, bounds.width, RESULT_PIN_PADDING_X * unit),
        y: origin(top, bottom, h, bounds.y, bounds.height, RESULT_PIN_PADDING_Y * unit),
        width: w, height: h,
      };
    }
  }
  return {
    x: (left + right - w) / 2,
    y: (top + bottom - h) / 2,
    width: w,
    height: h,
  };
}
