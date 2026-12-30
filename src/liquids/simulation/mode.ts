// The mask worker runs after navigation, independently of the world-generation
// pool. Firefox can report fewer cores and a secondary coarse pointer in a
// private window. Neither should change the materials in the same desktop view.
function desktopMaterials() {
  if (typeof navigator === 'undefined' || typeof window === 'undefined' ||
      typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return false;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  if (memory != null && memory < 4) return false;
  return navigator.maxTouchPoints === 0 ||
    !!window.matchMedia?.('(pointer: fine) and (hover: hover)').matches;
}
export const supportsGeneratedMaterials = desktopMaterials();

// A link opts into a display comparison. Never change seed data or saved preferences.
function requestedView() {
  if (typeof location === 'undefined' || !location.search.includes('material-preview=')) return;
  const mode = new URLSearchParams(location.search).get('material-preview');
  if ((mode === 'initial' || mode === 'settled') && supportsGeneratedMaterials) return mode;
}
export const materialPreview = requestedView();

// Keep seed-authored rooms and level surfaces independent of the camera.
// The finite simulation window can drain a different amount after a pan.
// Only run it when explicitly comparing the simulation on a capable desktop.
export const useSeedBasins = supportsGeneratedMaterials && materialPreview !== 'initial';
export const settleMaterials = materialPreview === 'settled';
