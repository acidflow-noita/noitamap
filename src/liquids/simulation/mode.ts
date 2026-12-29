import { useParallelPipeline } from '../../telescope/parallel-pipeline';

// A link opts into a display comparison. Never change seed data or saved preferences.
function requestedView() {
  if (typeof location === 'undefined' || !location.search.includes('material-preview=')) return;
  const mode = new URLSearchParams(location.search).get('material-preview');
  if ((mode === 'initial' || mode === 'settled') && useParallelPipeline()) return mode;
}
export const materialPreview = requestedView();

// Only explicit comparison links override baked pixels and saved cameras.
// On eligible desktops a generated view settles powder once navigation stops.
export const settleMaterials = materialPreview !== 'initial' && useParallelPipeline();
