import type { Viewer } from 'openseadragon';

/** Keep OSD's pointer capture, single-finger drag and normal taps. Only
 * replace the two-finger transform and its transition back to a drag. */
export function installMapTouch(viewer: Viewer): void {
  let pinched = false;
  viewer.addHandler('canvas-press', () => { pinched = false; });
  // OSD 6.1.1 decrements contacts on both pointerup and pointerleave.
  // Restore the surviving captured finger so it can keep dragging.
  viewer.addHandler('canvas-exit', event => {
    if (event.pointerType !== 'touch') return;
    const touches = event.tracker.getActivePointersListByType('touch');
    if (touches.contacts === 0 && touches.getLength() === 1 && touches.getByIndex(0)?.captured) {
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
    const { distance, lastDistance, center, lastCenter } = event;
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
