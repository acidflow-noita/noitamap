import { AppOSD, type ZoomPos } from './app_osd';
import { isDynamicMap, startMapVersionCheck } from './data_sources/tile_data';
import { watchMapSettings } from './map-settings';
import { openingURL } from './data_sources/url';
import { generationToken, startInitialDaily } from './initial-daily';
import { clearRetiredMapSettings, getStoredRenderer, isInstantTerrainEnabled } from './renderer_settings';
import { warmOpeningWorkers } from './opening-workers';
import { measureMapReload, showStartupFailure, startWhenReady } from './startup';
import { negotiateTabHandoff } from './tab-coordinator';
import { assertElementById } from './util';

async function openViewer(mount: HTMLElement, versions: ReturnType<typeof startMapVersionCheck>, pos?: ZoomPos) {
  const map = versions.mapName;
  const osd = new AppOSD(mount, getStoredRenderer() === 'webgl');
  if (map === 'dynamic-main-branch') measureMapReload(osd.viewer);
  try {
    await osd.openBaseMap(map, pos, versions);
    document.getElementById('loadingIndicator')?.style.setProperty('display', 'none');
    return { osd, map };
  } catch (error) {
    osd.viewer.destroy();
    throw error;
  }
}

const handoff = negotiateTabHandoff();
startWhenReady(async () => {
  if (!await handoff) return;
  clearRetiredMapSettings();
  const route = openingURL();
  watchMapSettings();
  const mount = assertElementById('osContainer', HTMLElement);
  // Ownership is settled. Overlap the existing version probes with the module
  // requests and viewer setup so more static tiles get their final URLs.
  const versions = startMapVersionCheck(route.map ?? 'dynamic-main-branch');
  if (versions.mapName === 'dynamic-main-branch' && route.seed !== undefined &&
      !route.dailySeed && !route.ngPlus && isInstantTerrainEnabled()) warmOpeningWorkers(route.seed);
  const live = route.seed !== undefined && !route.dailySeed && isDynamicMap(versions.mapName)
    ? import('./initial-generation') : undefined;
  const opening = openViewer(mount, versions, route.pos).catch(error => {
    console.warn('[Noitamap] Map failed to open, falling back to regular-main-branch:', error);
    return openViewer(mount, startMapVersionCheck('regular-main-branch'), route.pos);
  });
  const daily = startInitialDaily(route, opening);
  if (!daily && live) {
    const token = generationToken;
    void live.then(api => api.startInitialGeneration(route, opening, token))
      .catch(() => {}); // Optional lookup; normal startup still checks the cache.
  }
  const [{ initializeMapUI, reportMapStartupFailure }, opened] = await Promise.all([import('./main'), opening]);
  await initializeMapUI(opened.osd, opened.map, route, daily).catch(reportMapStartupFailure);
}, showStartupFailure);
