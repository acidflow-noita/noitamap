import { warmAssetPage } from '../data-archive';
import { warmPages } from 'virtual:noitamap-asset-pages';
import { biomeBackgroundRevisions } from 'virtual:noitamap-data-archives';
import { packs, provenance as scenes } from 'virtual:noitamap-scene-assets';
import { provenance as terrain } from 'virtual:noitamap-telescope-asset-identity';
import { url as atlas, revision as atlasRevision } from 'virtual:noitamap-marker-atlas';
import sprites from '../data/spritesheet-revision.json';
import { fullPixelDataAssets } from './full-pixel-data';
import { downloadTerrainTexture } from './texture-download';
import { immutableTelescopeAssets as storage, revisionedAssetUrl } from './immutable-assets';
import type { DailyAssetReply, DailyAssetRequest } from './daily-asset-worker-protocol';

/** This worker only fetches immutable source bytes. Killing it interrupts the
 * optional request without touching the foreground viewer or its workers. */
export async function prepareDailyAssets(request: DailyAssetRequest, report: (reply: DailyAssetReply) => void) {
  const started = performance.now();
  let prepared = 0, failures = 0;
  const fork = request.fullPixels ? 'full' : 'approx';
  const jobs: [key: string, revision: string, fetchAndStore: () => Promise<void>][] = [];
  function asset(key: string, revision: string, source: string, urlIncludesRevision = false, texture?: string) {
    const absolute = new URL(source, request.baseUrl).href;
    const url = urlIncludesRevision ? absolute : revisionedAssetUrl(absolute, revision);
    jobs.push([key, revision, async () => {
      const download = (location: string) => fetch(location, {
        cache: 'force-cache', priority: 'low', signal: AbortSignal.timeout(30_000),
      });
      const result = await storage.fetch(key, revision, () => texture
        ? downloadTerrainTexture(texture, url, download, request.baseUrl) : download(url));
      if (!result.ok) throw Error('HTTP ' + result.status);
      await storage.flushWrites();
    }]);
  }
  asset('marker-spritesheet', sprites, './assets/spritesheet.png?v=' + sprites, true);
  asset('marker-atlas', atlasRevision, atlas);
  for (const name of [fork, 'pixels'] as const) asset('prepared-scenes/' + name, scenes, packs[name].url);
  for (const [name, url] of Object.entries(fullPixelDataAssets)) asset('full-pixel/' + name, terrain, url, false, name);
  for (const page of warmPages) jobs.push([page.file, page.revision, () => warmAssetPage(page, request.baseUrl)]);
  for (const [name, revision] of Object.entries(biomeBackgroundRevisions))
    asset('biome-background/' + name, revision, './biome_bg/' + name);
  const other = fork === 'full' ? 'approx' : 'full';
  asset('prepared-scenes/' + other, scenes, packs[other].url);

  let consecutiveFailures = 0;
  for (const [key, revision, run] of jobs) {
    let startedDownload = false;
    try {
      if (await storage.isStored(key, revision)) continue;
      startedDownload = true;
      await run();
      if (!await storage.isStored(key, revision)) {
        failures++;
        report({ type: 'failure', asset: key, error: 'Browser did not keep the download' });
        break;
      }
      prepared++;
      consecutiveFailures = 0;
    } catch (error) {
      failures++;
      report({ type: 'failure', asset: key, error: String(error) });
      // A missing optional file should not starve everything behind it.
      // If storage or the connection went away, retry on the next idle pass.
      if (!startedDownload || navigator.onLine === false || ++consecutiveFailures >= 2) break;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  report({ type: 'done', prepared, failures, elapsedMs: performance.now() - started });
}
self.onmessage = (event: MessageEvent<DailyAssetRequest>) => {
  void prepareDailyAssets(event.data, reply => self.postMessage(reply));
};
