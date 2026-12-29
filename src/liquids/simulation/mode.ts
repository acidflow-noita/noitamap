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

// Only explicit comparison links override baked pixels and saved cameras.
// On eligible desktops the generated view settles powder and liquid together.
export const settleMaterials = materialPreview !== 'initial' && supportsGeneratedMaterials;
