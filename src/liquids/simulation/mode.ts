import { desktopInput } from '../../telescope/desktop-input';

// This pass reuses the liquid mask worker after navigation. It does not
// need the extra CPU cores used by parallel world generation. Keep the
// existing lightweight path on touch devices and memory-constrained hosts.
function desktopMaterials() {
  if (typeof navigator === 'undefined' || typeof Worker === 'undefined' ||
      typeof OffscreenCanvas === 'undefined' || !desktopInput(navigator)) return false;
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  return memory == null || memory >= 4;
}
const supported = desktopMaterials();

// A link opts into a display comparison. Never change seed data or saved preferences.
function requestedView() {
  if (typeof location === 'undefined' || !location.search.includes('material-preview=')) return;
  const mode = new URLSearchParams(location.search).get('material-preview');
  if ((mode === 'initial' || mode === 'settled') && supported) return mode;
}
export const materialPreview = requestedView();

// Only explicit comparison links override baked pixels and saved cameras.
// On eligible desktops the generated view settles powder and liquid together.
export const settleMaterials = materialPreview !== 'initial' && supported;
