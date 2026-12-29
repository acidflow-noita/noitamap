// On Firefox, linking the worker's particle program can serialize canvas
// readbacks across WebGL contexts. Avoid snapshots during the first
// frame. A lost worker must not stall future snapshots.
const linking = new WeakMap<object, number>();

// Portal placement can own the app wrapper while the opening-camera and
// liquid capture callbacks own the underlying OpenSeadragon viewer.
function owner(viewer: object) {
  return (viewer as { viewer?: object }).viewer ?? viewer;
}

export function setPortalLinking(viewer: object, active: boolean) {
  if (active) linking.set(owner(viewer), performance.now() + 1000);
  else linking.delete(owner(viewer));
}

export function portalLinking(viewer: object) {
  const until = linking.get(owner(viewer));
  return until !== undefined && performance.now() < until;
}
