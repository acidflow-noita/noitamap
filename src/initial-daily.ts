import type { AppOSD } from './app_osd';
import { openingMapIn } from './opening-map-view';
import { NG_PLUS_MAP, type MapName } from './data_sources/tile_data';
import { dailyMapPrefix } from './telescope/daily-bake-status';
import type { URLState } from './data_sources/url';
import { fetchDailySeed } from './data_sources/daily_seed';
import { isLightMode } from './light-mode';
import { shouldUseBakedTerrain } from './renderer_settings';
import { showSeededSky, skyStartTime } from './sky/layer';
import { isSimplisticBackground } from './simplistic-background';
import { addBakedDZIsToOSD, probeBakedDZIs, type BakedDziProbeOk, type BakedDziProbeResult, type BakedSky } from './telescope/baked-dzi-loader';

// Opening tiles and the full generation pipeline share ownership of the viewer.
export let generationToken = 0;
export function beginDynamicRequest(): number {
  return ++generationToken;
}

export function addBakedWorlds(osd: AppOSD, bake: BakedDziProbeOk, token: number): void {
  const visible = isLightMode() ? bake.placements.filter(p => p.pw === 0) : bake.placements;
  const frame = openingMapIn(osd.element);
  const items: any[] = [];
  if (frame && !frame.hidden) {
    const afterDraw = () => {
      if (token === generationToken && !frame.hidden) {
        if (!items.some(item => item.getDrawArea() && item.getFullyLoaded())) return;
        frame.finish();
      }
      osd.removeHandler('update-viewport', afterDraw);
    };
    osd.addHandler('update-viewport', afterDraw);
  }
  addBakedDZIsToOSD(osd, visible, item => {
    // DZI discovery can finish after a seed switch has cleared the old world.
    if (token !== generationToken) osd.world.removeItem(item);
    else if (frame && !frame.hidden) items.push(item);
  });
}

export interface InitialDaily {
  token: number;
  today: Promise<number>;
  tiles: Promise<BakedDziProbeResult | null>;
}

export function startInitialDaily(route: URLState, opening: Promise<{ osd: AppOSD; map: MapName }>): InitialDaily | undefined {
  const mapName = route.map ?? 'dynamic-main-branch';
  if ((mapName !== 'dynamic-main-branch' && mapName !== NG_PLUS_MAP) || (route.ngPlus ?? 1) > 1 || (route.seed !== undefined && !route.dailySeed)
    || !shouldUseBakedTerrain(window.location.search)) return;

  const token = beginDynamicRequest();
  const today = fetchDailySeed();
  const prefix = dailyMapPrefix('daily', mapName === NG_PLUS_MAP ? 1 : 0);
  const startSky = (seed: number, sky: BakedSky, generatedAt?: string) => {
    void opening.then(({ osd, map }) => {
      if (token === generationToken && map === mapName && !isSimplisticBackground())
        showSeededSky(osd, seed, mapName === NG_PLUS_MAP ? 1 : 0, skyStartTime(sky, generatedAt, Date.now()), sky.skyOverviewUrl);
    }).catch(() => {});
  };
  // An unpinned URL needs today's three manifests regardless of the seed value.
  // A pinned Daily URL may refer to yesterday. Check its identity first.
  const probe = (route.seed === undefined
    ? probeBakedDZIs(prefix, today, undefined, startSky)
    : today.then(seed => seed === route.seed ? probeBakedDZIs(prefix, seed, undefined, startSky) : null)
  ).catch(() => null);
  const tiles = opening.then(async ({ osd, map }) => {
    if (map !== mapName || token !== generationToken) return null;
    osd.addOnceHandler('map-change-start', () => {
      if (token === generationToken) beginDynamicRequest();
    });
    const result = await probe;
    if (token !== generationToken) return null;
    if (result?.baked) addBakedWorlds(osd, result, token);
    return result;
  }).catch(() => null);
  return { token, today, tiles };
}
