import type { GesturePoint, MouseTracker, Viewer } from 'openseadragon';

declare const OpenSeadragon: { MouseTracker: { gesturePointVelocityTracker?: {
  removePoint(tracker: MouseTracker, point: GesturePoint): void;
} } };

/** Keep OSD's pointer capture, single-finger drag and normal taps. Only
 * replace the two-finger transform and its transition back to a drag. */
export function installMapTouch(viewer: Viewer): void {
  let pinched = false, newPair = false;
  viewer.addHandler('canvas-press', event => {
    pinched = newPair = false;
    // Stop a previous fling or double-tap spring where the finger landed.
    const v = viewer.viewport;
    if (event.pointerType !== 'touch' || !v) return;
    const center = v.getCenter(true), zoom = v.getZoom(true);
    if (zoom !== v.getZoom()) v.zoomTo(zoom, undefined, true);
    if (!center.equals(v.getCenter())) v.panTo(center, true);
  });

  // OSD 6.1.1 removes points from its velocity timer on pointerup only.
  // A system-cancelled gesture otherwise retains its DOM target forever.
  const tracker = (viewer as Viewer & { innerTracker: MouseTracker }).innerTracker;
  const velocity = OpenSeadragon.MouseTracker.gesturePointVelocityTracker;
  const cancel = (event: PointerEvent) => {
    if (event.pointerType !== 'touch') return;
    const touches = tracker.getActivePointersListByType('touch');
    const point = touches.getById(event.pointerId);
    if (!point?.captured) return;
    velocity?.removePoint(tracker, point);
    pinched = true;
    newPair = touches.contacts === 3;
    if (touches.contacts === 1) {
      // Unblock search and background work without simulating a click,
      // fling, or a drawing tool's commit-on-release.
      viewer.raiseEvent('canvas-drag-end', { tracker, pointerType: 'touch', originalEvent: event,
        position: point.currentPos, speed: 0, direction: 0, shift: false, preventDefaultAction: true });
    }
  };
  viewer.canvas.addEventListener('pointercancel', cancel, true);
  viewer.addOnceHandler('before-destroy', () => {
    viewer.canvas.removeEventListener('pointercancel', cancel, true);
    for (const point of tracker.getActivePointersListByType('touch').asArray()) {
      if (point.captured) velocity?.removePoint(tracker, point);
    }
  });

  // OSD 6.1.1 decrements contacts on both pointerup and pointerleave.
  // Restore all surviving fingers, including a three-to-two transition.
  viewer.addHandler('canvas-exit', event => {
    if (event.pointerType !== 'touch') return;
    const touches = event.tracker.getActivePointersListByType('touch');
    if (touches.contacts + 1 === touches.getLength() && touches.asArray().every(p => p.captured)) {
      newPair = touches.getLength() === 2;
      touches.addContact();
      pinched = true;
    }
  });
  viewer.addHandler('canvas-pinch', event => {
    if (event.pointerType !== 'touch') return;
    pinched = true;
    const viewport = viewer.viewport;
    if (!viewport || event.preventDefaultPanAction || event.preventDefaultZoomAction) return;
    event.preventDefaultPanAction = event.preventDefaultZoomAction = true;
    const { distance, center } = event;
    let { lastDistance, lastCenter } = event;
    // When either original finger lifts, OSD still reports the old
    // pair's midpoint and distance for the first movement of the new pair.
    if (newPair && event.originalEvent && 'pointerId' in event.originalEvent) {
      newPair = false;
      const [a, b] = event.gesturePoints;
      const moved = a.id === event.originalEvent.pointerId ? a : b;
      lastDistance = moved.lastPos.distanceTo((moved === a ? b : a).currentPos);
      lastCenter = center.plus(moved.lastPos.minus(moved.currentPos).divide(2));
    }
    if (!(distance > 0 && lastDistance > 0)) return;

    // OSD 6.1.1 defers a reference-point zoom's center shift to the next
    // frame. Another pointer move in that frame can overwrite it. Preserve
    // the old midpoint in world space and commit the new center immediately.
    const zoom = viewport.getZoom(true) * distance / lastDistance;
    const bounded = Math.max(viewport.getMinZoom(), Math.min(viewport.getMaxZoom(), zoom));
    const anchor = viewport.pointFromPixel(lastCenter, true);
    viewport.zoomTo(bounded, undefined, true);
    viewport.panBy(anchor.minus(viewport.pointFromPixel(center, true)), true);
    viewport.applyConstraints(true);
  }, undefined, -1); // Let drawing and other gesture owners cancel first.

  // A fast pinch can leave the last finger near its starting point. OSD
  // can report that release as a quick tap or fling using the pinch speed.
  viewer.addHandler('canvas-drag-end', event => {
    if (!pinched || event.pointerType !== 'touch') return;
    event.preventDefaultAction = true;
    viewer.viewport.applyConstraints(true);
  });
  let previousPinch = false, ignoreDoubleTap = false;
  viewer.addHandler('canvas-click', event => {
    // OSD still counts a prevented quick click toward its next double tap.
    if (event.quick) {
      ignoreDoubleTap = pinched || previousPinch;
      previousPinch = pinched;
    }
    if (pinched) event.preventDefaultAction = true;
  });
  viewer.addHandler('canvas-double-click', event => {
    if (ignoreDoubleTap) event.preventDefaultAction = true;
  });
}
