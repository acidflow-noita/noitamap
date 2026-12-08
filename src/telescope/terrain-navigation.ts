type Point = { x: number; y: number; clone(): Point };
type Pose = { center: Point; zoom: number; rotation: number };

const same = (a: Pose, b: Pose) => a.zoom === b.zoom && a.center.x === b.center.x && a.center.y === b.center.y
  && a.rotation === b.rotation;

/** OSD has one camera for terrain, baked artwork, overlays and hit testing.
 * Its springs keep accepting input while the renderer prepares the target.
 * Advance the displayed camera only through views with enough source pixels. */
export function followTerrainCamera<P>(viewport: any, plan: (current: boolean) => P, ready: (plan: P) => boolean) {
  if (typeof viewport.update !== 'function') return;
  const { getCenter, getZoom, getRotation, zoomTo, update } = viewport;
  const pose = (current: boolean): Pose => ({
    center: getCenter.call(viewport, current), zoom: getZoom.call(viewport, current), rotation: getRotation.call(viewport, current),
  });
  let displayed: Pose | undefined = pose(true);
  function using<T>(camera: Pose | undefined, run: () => T): T {
    const previous = displayed;
    displayed = camera;
    try { return run(); } finally { displayed = previous; }
  }
  const canShow = (camera: Pose) => using(camera, () => ready(plan(true)));
  const targetPlan = () => using(undefined, () => plan(false));

  viewport.getZoom = function(current: boolean) {
    return current && displayed ? displayed.zoom : getZoom.call(this, current);
  };
  viewport.getRotation = function(current: boolean) {
    return current && displayed ? displayed.rotation : getRotation.call(this, current);
  };
  viewport.getCenter = function(current: boolean) {
    // OSD derives a wheel gesture's target center from its zoom reference point.
    if (!current && this.zoomPoint && displayed) return using(undefined, () => getCenter.call(this, current));
    return current && displayed ? displayed.center.clone() : getCenter.call(this, current);
  };
  viewport.zoomTo = function(zoom: number, anchor?: Point, immediately?: boolean) {
    // Immediate anchored zooms adjust the springs inside zoomTo, before update.
    if (immediately && anchor) return using(undefined, () => zoomTo.call(this, zoom, anchor, immediately));
    return zoomTo.call(this, zoom, anchor, immediately);
  };
  function advance(from: Pose, current: Pose, target: Pose) {
    if (same(from, target)) return from;
    if (canShow(current)) return current;
    if (!same(current, target) && canShow(target)) return target;
    if (same(from, current)) return from;
    // Keep moving within the available image. Interpolating view widths also
    // keeps a wheel gesture's world-space anchor under the pointer.
    let low = 0, high = 1, best = from;
    for (let i = 0; i < 7; i++) {
      const t = (low + high) / 2;
      const center = from.center.clone();
      center.x += (current.center.x - center.x) * t;
      center.y += (current.center.y - center.y) * t;
      const trial = { center, zoom: 1 / ((1 - t) / from.zoom + t / current.zoom),
        rotation: from.rotation + t * (current.rotation - from.rotation) };
      if (canShow(trial)) { best = trial; low = t; }
      else high = t;
    }
    return best;
  }
  viewport.update = function(...args: any[]) {
    const previous = displayed!;
    // Run spring integration and zoom anchoring on the original camera.
    const changed = using(undefined, () => update.apply(this, args));
    const next = using(undefined, () => advance(previous, pose(true), pose(false)));
    displayed = next;
    return changed || !same(previous, next);
  };
  return { targetPlan, dispose() { Object.assign(viewport, { getCenter, getZoom, getRotation, zoomTo, update }); } };
}
