import { painterFromArchive } from './art';
import { loadSkyMask, restoreCaptureEdges, type SkyTempleRegion } from './mask';
import type { SkyRect } from './parallax';
import { startingSky } from './start-state';

export interface SkySetup {
  mode: 'regular' | 'ng-plus' | 'nightmare';
  seed: number;
  ngPlus: number;
  startedAt: number;
  light: boolean;
  versions: Record<string, string>;
}
type Request = { type: 'start'; setup: SkySetup } | { type: 'paint'; rect: SkyRect; id: number }
  | { type: 'cancel'; id: number };

async function loadPainter(setup: SkySetup, regions: readonly SkyTempleRegion[]) {
  const response = await fetch(new URL('./sky-art.bin', import.meta.url));
  if (!response.ok) throw new Error('Sky artwork unavailable: ' + response.status);
  const state = startingSky(setup.seed, setup.ngPlus, new Date(setup.startedAt));
  return painterFromArchive(response, state, regions);
}

let setup: SkySetup;
let mask: ReturnType<typeof loadSkyMask> | undefined;
let painter: ReturnType<typeof loadPainter> | undefined;
const pending = new Map<number, AbortController>();
self.onmessage = async ({ data }: MessageEvent<Request>) => {
  if (data.type === 'start') { setup = data.setup; return; }
  if (data.type === 'cancel') { pending.get(data.id)?.abort(); return; }
  const { rect, id } = data;
  const request = new AbortController();
  pending.set(id, request);
  try {
    const guide = await (mask ??= loadSkyMask(setup.mode, { light: setup.light, versions: setup.versions })
      .catch(error => { mask = undefined; throw error; }));
    request.signal.throwIfAborted();
    const coverage = await guide.raster(rect.x, rect.y, rect.width, rect.height, rect.step, request.signal);
    request.signal.throwIfAborted();
    if (!coverage.alpha.some(Boolean)) { self.postMessage({ id }); return; }
    const paint = await (painter ??= loadPainter(setup, guide.templeRegions).catch(error => { painter = undefined; throw error; }));
    request.signal.throwIfAborted();
    const rgba = restoreCaptureEdges(paint(rect, coverage.alpha), coverage);
    self.postMessage({ id, rgba }, { transfer: [rgba.buffer] });
  } catch (error) {
    if (!request.signal.aborted) self.postMessage({ id, error: String(error) });
  } finally {
    pending.delete(id);
    // Release the viewer's single paint slot even during a fast pan.
    if (request.signal.aborted) self.postMessage({ id, cancelled: true });
  }
};
