import type { WorkerScenes } from '../telescope/worker-scenes';

// The production placement worker substitutes compact metadata at build time.
// All other contexts use the complete pack, including non-Vite callers.
const load: (() => WorkerScenes) | undefined = undefined;
export default load;
