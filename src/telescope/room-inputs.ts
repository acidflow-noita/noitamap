import { loadOnce } from './load-once';

// Keep the imports warm between seeds. The renderer, grid windows and
// placement-specific pixels still belong to a single generation.
export const roomArtwork = loadOnce(() => import('./room-art'));
export const roomMaterials = loadOnce(() => import('./room-materials'));
