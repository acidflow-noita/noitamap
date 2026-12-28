import type { AtlasEntry } from './marker-projection';
import type { PackedMarkers } from './marker-records';
import { drawMarkerLayers, markerLayerCapacity, type DrawSprite } from './marker-layers';
import { planFor, type Request } from './marker-plan';

export type Camera = {
  width: number; height: number; x: number; y: number; scale: number; density: number;
  cx: number; cy: number; left: number; top: number;
};
export type OverviewHint = { camera: Camera; port: MessagePort };
export type Overview = { plan: Request; commands: Float64Array; offsets: Uint32Array; rotated: Uint8Array };

/** Predict an unrotated OSD projection while the main thread is busy.
 * Repeat the pivot subtraction and addition even at zero degrees, then
 * round through Canvas just like the drawer. The page checks its actual
 * transform before using the frame. */
export function overviewPlan(camera: Camera, bounds: PackedMarkers['bounds']) {
  const { x, y, cx, cy, left, top, scale, density } = camera;
  const { originX, originY, bboxWidth, bboxHeight } = bounds;
  const px = (u: number) => (u - cx + cx - x) * scale + left;
  const py = (v: number) => (v - cy + cy - y) * scale + top;
  const a = px(originX), b = py(originY);
  const ctx = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  ctx.transform((px(originX + 1) - a) * density, 0, 0, (py(originY + 1) - b) * density, a * density, b * density);
  return planFor(ctx.getTransform(), bboxWidth, bboxHeight, camera, true);
}

/** Only losslessly encoded creature groups bypass ordinary marker
 * projection. These never carry custom flags. The page independently
 * checks every rotation against the restored POI before adoption. */
export function compileOverview(packed: PackedMarkers, atlas: Record<string, AtlasEntry>, turns: number[]) {
  const { coordinates: coords, references: refs, sprites, bounds } = packed;
  const count = refs.length / 6, rotated = new Uint8Array(count);
  for (const i of turns) rotated[i] = 1;
  // Resolve each sprite dictionary entry once. Poses, mounts and other
  // layered sprites still run through the common projection below.
  const singles = sprites.map(key => typeof key === 'string' ? atlas[key] : undefined);
  const layers = sprites.map(markerLayerCapacity);
  let capacity = 0;
  for (let i = 4; i < refs.length; i += 6) capacity += layers[refs[i]];
  const data = new Float64Array(capacity * 7), offsets = new Uint32Array(count + 1);
  let used = 0;
  const emit: DrawSprite = (sx, sy, w, h, x, y, _dw, _dh, turn) => {
    data[used++] = sx; data[used++] = sy; data[used++] = w; data[used++] = h;
    data[used++] = x; data[used++] = y; data[used++] = Number(turn);
  };
  for (let i = 0; i < count; i++) {
    offsets[i] = used;
    const j = i * 6;
    const key = refs[j + 4], entry = singles[key];
    // A single, same-sized sprite has no relative frame offset. Preserve
    // the full layer calculation for animation crops, mounts and limbs.
    if (entry && entry.w === coords[j + 2] && entry.h === coords[j + 3] && entry.w >= 0 && entry.h >= 0) {
      const x = coords[j] - bounds.originX - (entry.ox ?? entry.w / 2);
      const y = coords[j + 1] - bounds.originY - (entry.oy ?? entry.h / 2);
      emit(entry.x, entry.y, entry.w, entry.h, x, y, entry.w, entry.h, !!rotated[i]);
    } else {
      drawMarkerLayers(atlas, sprites[key], false, !!rotated[i],
        coords[j + 2], coords[j + 3], coords[j], coords[j + 1],
        bounds.originX, bounds.originY, 0, 0, 1, 0, emit);
    }
  }
  offsets[count] = used;
  return { commands: data.subarray(0, used), offsets, rotated };
}

export function sendOverview(hint: OverviewHint, packed: PackedMarkers, atlas: Record<string, AtlasEntry>, turns: number[]) {
  try {
    if (packed.references.length < 4096 * 6) return;
    const plan = overviewPlan(hint.camera, packed.bounds);
    if (!plan?.world) return;
    const output = compileOverview(packed, atlas, turns);
    // Keep the page's native copy. The painter owns its copy for subsequent views.
    const commands = output.commands.slice();
    hint.port.postMessage({ commands, view: plan.view,
      world: plan.view === plan.world ? undefined : plan.world }, [commands.buffer]);
    return { ...output, plan };
  } catch { return; }
}
