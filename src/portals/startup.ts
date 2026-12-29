// On Firefox, linking the worker's particle program can serialize canvas
// readbacks across WebGL contexts. Defer only redundant snapshots during
// the first frame. A lost worker must not stall future snapshots.
const linking = new WeakMap<object, number>();

export function setPortalLinking(viewer: object, active: boolean) {
  if (active) linking.set(viewer, performance.now() + 1000);
  else linking.delete(viewer);
}

export function portalLinking(viewer: object) {
  const until = linking.get(viewer);
  return until !== undefined && performance.now() < until;
}
