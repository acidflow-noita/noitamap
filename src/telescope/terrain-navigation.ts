/** Keep the displayed world point and OSD's pointer anchor on the same spring.
 * Spread a large zoom over the available samples while its next level is
 * rendered. A slow paint cannot accumulate a jump to a hidden camera. */
export function paceTerrainZoom(viewer: any, sharpRoom: () => number, destinationReady: () => boolean) {
  const viewport = viewer.viewport, spring = viewport.zoomSpring;
  if (!spring?.update || !spring._exponential) return;
  const update = spring.update, zoomTo = viewport.zoomTo;
  let last = performance.now(), flying = false, gesture = false;
  let approachingSince = 0, direct = false;
  function step(this: any) {
    const before = this.current.value, now = performance.now();
    const dt = Math.min(32, Math.max(1, now - last));
    last = now;
    const target = this.target.value;
    if (before === target) {
      direct = flying = false;
      return update.call(this);
    }
    if (direct && destinationReady()) {
      direct = flying = false;
      this.resetTo(target);
      return true;
    }
    const room = target > before ? sharpRoom() : Infinity;
    const remaining = Math.log(target / before);
    const approaching = flying && remaining > .0001 && remaining < .01;
    if (!approaching) approachingSince = 0;
    else approachingSince ||= now;
    const waitingForArt = approaching && now - approachingSince < 180 && !destinationReady();
    const changed = update.call(this);
    const distance = Math.log(this.current.value / before);
    let limit = dt * Math.LN2 / 200;
    if (room < target / before && remaining > .0001) {
      // Slow before crossing a sampling boundary. Wheel and pinch must still
      // make visible progress even if the worker is busy for an entire gesture.
      const minimum = flying ? dt * .00006 : dt * Math.LN2 / 750;
      limit = Math.min(limit, Math.max(minimum, Math.log(room) * -Math.expm1(-dt / 100)));
    }
    // Wheel, pan and pinch never wait for tiles. A programmatic flight can
    // spend its final subpixel of motion waiting for its destination artwork.
    if (waitingForArt)
      limit = Math.min(limit, Math.log(target / before) * -Math.expm1(-dt / 180));
    if (!Number.isFinite(distance) || Math.abs(distance) <= limit) return changed;
    this.current.value = before * Math.exp(Math.sign(distance) * limit);
    this.current._logValue = Math.log(this.current.value);
    return true;
  }
  function pacedZoomTo(this: any, zoom: number, anchor?: any, immediately?: boolean) {
    const factor = zoom / this.getZoom(true);
    direct = !gesture && !!immediately && factor > 2;
    flying = !gesture && factor > 2 && (!immediately || factor > sharpRoom());
    // An explicit jump requests its destination immediately. The spring
    // applies the ready zoom inside OSD's own pointer-anchor adjustment.
    return zoomTo.call(this, zoom, anchor, immediately && !flying && !direct);
  }
  function cancelDirect() {
    if (direct) zoomTo.call(viewport, viewport.getZoom(true), null, true);
    direct = flying = false;
    gesture = true;
    queueMicrotask(() => { gesture = false; });
  }
  const reverse = ({ scroll, preventDefaultAction }: { scroll: number; preventDefaultAction: boolean }) => {
    if (preventDefaultAction || !scroll) return;
    cancelDirect();
    const current = viewport.getZoom(true);
    if ((viewport.getZoom(false) - current) * scroll < 0) zoomTo.call(viewport, current, null, true);
  };
  viewport.zoomTo = pacedZoomTo;
  spring.update = step;
  viewer.addHandler('canvas-scroll', reverse);
  for (const name of ['canvas-press', 'canvas-pinch']) viewer.addHandler(name, cancelDirect);
  function dispose() {
    if (spring.update === step) {
      if (!spring.isAtTargetValue()) zoomTo.call(viewport, viewport.getZoom(true), null, true);
      spring.update = update;
    }
    if (viewport.zoomTo === pacedZoomTo) viewport.zoomTo = zoomTo;
    viewer.removeHandler('canvas-scroll', reverse);
    for (const name of ['canvas-press', 'canvas-pinch']) viewer.removeHandler(name, cancelDirect);
  }
  return { get direct() { return direct; }, dispose };
}
