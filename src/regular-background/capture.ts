import { getTileData, isRegularBackground, type startMapVersionCheck } from '../data_sources/tile_data';
import { nativeLevel } from './tiles';
import { showLoadingTemples } from './temples';

/** A published capture is a complete DZI. Keep OSD's normal download,
 * decode, zoom and eviction paths, including on browsers without workers. */
export function installRegularBackground(osd: any, sources: { tileSource: any }[],
  versions: ReturnType<typeof startMapVersionCheck>, onFailure: () => void) {
  const origins = new Set<string>();
  const entries = getTileData('dynamic-main-branch');
  for (const { tileSource: s } of sources) {
    const entry = entries.find(e => e.url.replace(/\.dzi$/, '_files/') === s.tilesUrl);
    if (!entry || s.maxLevel !== nativeLevel) return;
    const origin = new URL(entry.url).origin;
    if (!isRegularBackground(versions.unconfirmed.has(origin) ? entry.versionHint : versions.cached[origin])) return;
    origins.add(origin);
  }
  if (!origins.size) return;
  const stopTemples = showLoadingTemples(osd);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    stopTemples?.();
    osd.__regularBackground = false;
    osd.removeHandler('map-change-start', close);
    osd.removeHandler('before-destroy', close);
  };
  osd.addHandler('map-change-start', close);
  osd.addHandler('before-destroy', close);
  osd.__regularBackground = true;
  // A rollback to the unpainted capture must restore the generated layer.
  for (const origin of origins) void versions.pending.get(origin)?.then(version => {
    if (!closed && version && !isRegularBackground(version)) {
      close();
      onFailure();
    }
  }, () => {});
}
