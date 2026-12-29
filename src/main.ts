import type { CompiledLabels } from './telescope/compiled-search';
import * as bootstrap from "./bootstrap";
import { scheduleMapAssetWarmup } from './telescope/daily-asset-prewarm';
import { refreshVisitedBakes } from './telescope/baked-retention-client';
bootstrap.installProBootstrapBridge();
import { clearCreatureSpawnBiomeFocus, focusCreatureSpawnBiomes, frameCreatureSpawnBiomes, resolveCreatureSpawnBiomes } from "./data_sources/creature-spawn-biomes";
import { setCreatureSpawnNavigation } from "./creature-spawn-navigation";
import { mountCreatureSpawnNotice } from "./creature-spawn-notice";
import { createCreatureSpawnSharing } from "./creature-spawn-sharing";
import { dismissEnclosingPopup, getExtendedCreature, isProUser, loadExtendedCreatures } from "./extended-info";
import { ReportMapHighlights } from './report-map-highlights';
import { getCachedDailyComparisonTarget, getCachedDailySeed, getCachedDailySeedIdentity } from './data_sources/daily_seed';
import { getPOIDisplayName } from "./telescope/poi-display-name";
import { getPOIBiomeDescription } from "./data_sources/biome-names";
import { getCachedGeneration } from "./telescope/tile-cache";
import { loadMarkerAtlas } from "./telescope/poi-spatial-index";
import { limitMainWorldPOIs } from "./telescope/world-coverage";
import { mapSurfaceSnapshot } from "./telescope/terrain-display";
import { telescopeSearchUrl } from './search/telescope-link';
import i18next, { initializeTranslations, STARTUP_MESSAGES, SUPPORTED_LANGUAGES } from "./i18n";
import { finishNavbarStartup, showStartupFailure } from './startup';
import type { AppOSD } from './app_osd';
import { beginDynamicRequest, type InitialDaily } from './initial-daily';
import type { URLState } from './data_sources/url';
import { setupDropOverlay } from "./drop-overlay";
import { createProLoader } from "./pro-loader";
import { cancelEditedSeed } from "./initial-generation";
import { registerTabHandoff } from "./tab-coordinator";
import { createModNavigation } from './mod-navigation';
import { createDynamicUI, updateDynamicUIVisibility, setDynamicUISeed, setDynamicUIBusy, createLoadingStripProgress } from "./dynamic_ui";
import {
  runDynamicMapFromURL,
  prepareSeedEntry,
  runDynamicMap,
  clearDynamicMap,
  getCurrentDynamicSeed,
  getCompletedDynamicSeed,
  getCurrentIsDaily,
  getCurrentNGPlus,
  getLastGenerationResult,
  buildPOIName,
  dailyCacheKey,
  ensureSeedCached,
} from "./dynamic-map";
import type { DynamicPOI } from "./dynamic-map";
import {
  onActiveDescriptorChange,
  onAltReady,
  getActiveDescriptor,
  getActiveSunUnlocks,
  primaryDescriptor,
  getAltResult,
  isVariantReady,
  UnlockDescriptor,
  resetUnlocksForNavigation,
} from "./unlocks-toggle";
import { cancelPendingDynamicTerrain, rebuildAltLayers, getAllPOIsFlat, exportBiomeRegionImages, prepareDecorationExport, exportDecorationCell, releaseDecorationExport, openTooltipForPOI, closePOICard, guardPOICardContext, resetPOICardContext, restorePOICardContext, getPOISpriteFirstFrame, applyHighValueOverlays } from "./telescope/telescope-osd-bridge";
import { getUnlocksFromURL } from "./unlocks";
import { setSunUnlocks } from "./portals";
import type { GenerationResult } from "./telescope/telescope-adapter";
import { isRenderer, getStoredRenderer, setStoredRenderer, clearStoredRenderer } from "./renderer_settings";

// --- Dev Console Commands (Early Initialization) ---
const isDev =
  /dev\.noitamap\.com|localhost|127\.0\.0\.1/.test(window.location.hostname) || window.location.protocol === "file:";

if (isDev) {
  (window as any).noitamap = {
    enableDrawing: () => {
      localStorage.setItem("noitamap-dev-drawing", "1");
      console.log("Drawing dev mode enabled. Refresh and open the sidebar.");
    },
    disableDrawing: () => {
      localStorage.removeItem("noitamap-dev-drawing");
      console.log("Drawing dev mode disabled. Refresh to hide the sidebar.");
    },
    exportData: () => {
      const result = getLastGenerationResult();
      if (!result) {
        console.warn("No dynamic generation data available to export.");
        return;
      }
      // Prepare serializable copy
      const exportable = {
        seed: result.seed,
        ngPlus: result.ngPlus,
        isNGP: result.isNGP,
        worldSize: result.worldSize,
        worldCenter: result.worldCenter,
        poisByPW: Object.entries(result.poisByPW).reduce((acc, [pw, pois]) => {
          acc[pw] = pois.filter(p => p.type !== "wand_alias").map((p) => {
            const { x, y, type, ...rest } = p;
            return { x, y, type, data: rest };
          });
          return acc;
        }, {} as any),
        pixelScenesByPW: Object.entries(result.pixelScenesByPW).reduce((acc, [pw, scenes]) => {
          acc[pw] = scenes.map((s) => ({ x: s.x, y: s.y, name: s.name, key: s.key }));
          return acc;
        }, {} as any),
        eyes: result.eyes,
        parallelWorlds: result.parallelWorlds,
        biomes: result.tileLayers.map((l) => ({ name: l.biomeName, x: l.correctedX, y: l.correctedY, w: l.w, h: l.h })),
      };
      const blob = new Blob([JSON.stringify(exportable, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `noitamap-seed-${result.seed}.json`;
      a.click();
      URL.revokeObjectURL(url);
      console.log(`Exported data for seed ${result.seed}`);
    },
    // Biomes are ready once a full render has completed (lastResult is set
    // after renderGenerationResult, which awaits the biome pass). Used by
    // build-daily-seed-images.cjs to wait for biomes, not POIs.
    biomesReady: () => {
      const r = getLastGenerationResult();
      return !!(r && r.tileLayers && r.tileLayers.length);
    },
    /** Raw generation result, for console inspection and debug harnesses. */
    getGeneration: () => getLastGenerationResult(),
    exportBiomeRegions: async () => {
      const result = getLastGenerationResult();
      if (!result) return null;
      return exportBiomeRegionImages(result);
    },
    // Serialized generation result (POIs, pixel scenes, biome map) for the
    // bake pipeline. build-daily-seed-images.cjs writes this as
    // generation.json; stitch-dzis.cjs splits it per world; the live map
    // loads it from the static workers and skips telescope entirely.
    exportGenerationData: async () => {
      const result = getLastGenerationResult();
      if (!result) return null;
      const { serializeGenerationForBake } = await import("./telescope/baked-generation");
      return serializeGenerationForBake(result);
    },
    // Decoration bake (pixel scenes + POI marker sprites) at native scale.
    // build-daily-seed-images.cjs calls prepareDecorationExport() once, then
    // exportDecorationCell(cx, cy) per non-empty 2048px world-grid cell; the
    // upscale step composites those cells onto the region fulls before stitch,
    // so the deployed pyramids carry scenes + creatures in their pixels.
    prepareDecorationExport: async () => {
      const result = getLastGenerationResult();
      if (!result) return null;
      return prepareDecorationExport(result);
    },
    exportDecorationCell: (cx: number, cy: number) => exportDecorationCell(cx, cy),
    releaseDecorationExport: () => releaseDecorationExport(),
    // Dev-only OSD drawer override. Default everywhere is "canvas" (the prod
    // setting in renderer_settings.ts). On localhost/dev.noitamap.com this
    // hook flips it via localStorage so we can A/B test perf and baked-DZI
    // edge fringing at zoom without shipping webgl to users.
    //   noitamap.setRenderer("webgl")  -> opt in, reload page
    //   noitamap.setRenderer("canvas") -> opt back to default, reload
    //   noitamap.getRenderer()         -> see what the next reload will use
    //   noitamap.clearRenderer()       -> wipe override, fall back to default
    setRenderer: (r: "canvas" | "webgl") => {
      if (r !== "canvas" && r !== "webgl") {
        console.warn('Use "canvas" or "webgl"'); return;
      }
      setStoredRenderer(r);
      console.log(`[Noitamap] Requested OSD drawer: ${r}; selected drawer after reload: ${getStoredRenderer()}.`);
    },
    getRenderer: () => getStoredRenderer(),
    clearRenderer: () => {
      clearStoredRenderer();
      console.log("[Noitamap] Renderer override cleared. Reload to use the default.");
    },
  };
  console.log('[Noitamap] Dev mode detected, "noitamap" commands available.');
}

// temporary comment to force deploy to CF
import { App } from "./app";
import {
  parseURL,
  updateURL,
  getEnabledOverlays,
  updateURLWithOverlays,
  updateURLWithSidebar,
  updateURLWithSeedReport,
  updateURLWithCanvas,
  updateURLWithSeed,
  updateURLWithNGPlus,
  updateURLWithSearch,
  reorderParams,
  clearTargetPoiId,
  normalizeSpawnCreatureId,
  updateURLWithCreatureSpawn,
} from "./data_sources/url";
import { asOverlayKey, createOverlays, ensureBiomeBoundaries, showOverlay, selectSpell, OverlayKey } from "./data_sources/overlays";
import { isMainPathBiome } from "./data_sources/main-path-biomes";
import { overlayToShort } from "./data_sources/param-mappings";
import { UnifiedSearch } from "./search/unifiedsearch";
import { asMapName, dynamicGameMode, isDynamicMap, NG_PLUS_MAP, ngPlusForMap, NIGHTMARE_DEFAULT_SEED, type MapName } from "./data_sources/tile_data";
import { addEventListenerForId, assertElementById, debounce } from "./util";
import { prepareMapMenu, createMapSelectorRenderer, refreshMapSelectorDate, updateMapLinkTranslations, NAV_LINK_IDENTIFIER } from "./nav";
import { initMouseTracker } from "./mouse_tracker";
import { isSpoilerFree, setSpoilerFree, onSpoilerFreeChange, isBakedSeedView } from "./spoiler-free";
import { isLightMode, setLightMode } from "./light-mode";
import { classicFirst, initStartMapToggle } from "./start-map";
import { installPopoverTouchDismiss } from "./popover-util";
import { isSkipCreatures, setSkipCreatures } from "./skip-creatures";
import { isPortalAnimations, setPortalAnimations } from "./portal-animations";
import { createLanguageSelector } from "./language-selector";
import { updateTranslations } from "./i18n-dom";
import { initializeMapChangelog } from "./map-changelog";
import { initKonamiCode } from "./konami";
import { AuthUI } from "./auth/auth-ui";
import { authService } from "./auth/auth-service";
import { createProGiftControls } from "./auth/pro-gifting";
import { DrawingUI } from "./drawing/drawing-ui";
import { setDrawingMapOwnership } from './drawing/poi-interaction';
import { createSeedReportButton } from "./seed-report-button";
import { createGuessrButton } from "./guessr-button";
import { installProNavbarDismissal } from './pro-sidebar-navbar';
import { placeBiomeBoundariesButton, placeToolbarMenusLast } from "./overflow-menu";
import { initChunkGrid, showChunkGrid, isChunkGridVisible } from "./drawing/chunk-grid";
import { initSideworld, toggleSideworld, mapHasSideworld, resetSideworld } from "./sideworld";
import { roundVisibleOverlayGroupEdges } from "./dynamic_ui";
import { getMaterialInfo, primeMaterialInfo } from "./material-info";

// Global reference to unified search for translation updates
let globalUnifiedSearch: UnifiedSearch | null = null;

let globalApp: App | null = null;

// Map-change callbacks registered by the pro bundle via onMapChange hook
const mapChangeCallbacks: Array<(mapName: string) => void> = [];

// Reference to unified search so the pro hook can update it
let _unifiedSearch: UnifiedSearch | null = null;
let _currentDynamicPOIs: DynamicPOI[] = [];
/**
 * Unfiltered POI list — keeps `entity`, `enemies`, `props` even when the
 * "skip creatures" performance toggle hides them on the map. Used by the
 * pro bundle's Seed Report so creature stats are correct regardless of the
 * map-rendering toggle.
 */
let _allDynamicPOIs: DynamicPOI[] = [];

// Export function to refresh search translations
export const refreshSearchTranslations = () => {
  if (globalUnifiedSearch) {
    globalUnifiedSearch.refreshTranslations();
  }
};

export function reportMapStartupFailure(error: unknown): void {
  showStartupFailure(error,
    i18next.t('startup.failed', { defaultValue: STARTUP_MESSAGES.failed }) || STARTUP_MESSAGES.failed,
    i18next.t('startup.retry', { defaultValue: STARTUP_MESSAGES.retry }) || STARTUP_MESSAGES.retry);
}

export async function initializeMapUI(osd: AppOSD, openedMap: MapName, urlState: URLState, initialDaily?: InitialDaily) {
  // Overlap the hit-test atlas with the toolbar. The Daily renderer joins
  // this same request after discovery, without fetching the sprite sheet.
  if (initialDaily) void loadMarkerAtlas().catch(() => {});
  // Locale loading and the first usable map can finish in either order.
  // Never put release notes on the viewer or generation promise chain.
  let changelog: ReturnType<typeof initializeMapChangelog>;
  let mapReady = false;
  function allowAnnouncements(ready: boolean) {
    if (ready === mapReady) return;
    mapReady = ready;
    changelog?.setMapReady(ready);
  }
  // Bundled English is usable immediately. A slow selected-language download
  // must not block the viewer or toolbar.
  void initializeTranslations().then(() => {
    updateTranslations();
    changelog = initializeMapChangelog();
    if (mapReady) changelog?.setMapReady(true);
  }).catch(error => {
    console.error("i18next initialization failed:", error);
  });

  const navbarBrandElement = assertElementById("navbar-brand", HTMLElement);
  const osdRootElement = assertElementById("osContainer", HTMLElement);
  const searchForm = assertElementById("search-form", HTMLFormElement);
  const overlayButtonsElement = assertElementById("overlay-selector", HTMLDivElement);
  const mapSelectorButton = assertElementById("mapSelectorButton", HTMLButtonElement);
  const classicLocked = classicFirst();
  const tooltipElement = assertElementById("coordinate", HTMLElement);
  const coordinatesText = tooltipElement.innerText;
  const rendererForm = assertElementById("renderer-form", HTMLFormElement);
  const loadingIndicator = assertElementById("loadingIndicator", HTMLElement);

  // Initialize renderer from storage
  const storedRenderer = getStoredRenderer();
  (rendererForm.elements as any)["renderer"].value = storedRenderer;

  const overlaysReady = osd.addMapOverlays(openedMap, { createOverlays });
  createLanguageSelector();
  updateTranslations();
  await overlaysReady;
  const app = App.fromViewer(osd, openedMap, overlayButtonsElement);
  // A cached opening can finish loading game data during overlaysReady.
  // Register progress listeners only once their app instance exists.
  // Handle map loading progress UI (non-blocking strip).
  const loadingProgress = createLoadingStripProgress();
  const _getTitle = () => document.getElementById("map-loading-title");
  let bakedViewActive = false;

  // Pin the phase label column to the widest phase translation
  // in the current language, so the percent column never shifts when the
  // phase text changes. Re-measure on language change.
  const _phaseKeys = [
    "loading.maps",
    "loading.mapData.downloading",
    "loading.mapData.generating",
    "loading.mapData.addingItems",
  ];
  const _recomputePhaseMinWidth = () => {
    const phaseEl = _getTitle();
    if (!phaseEl) return;
    const probe = document.createElement("span");
    const cs = getComputedStyle(phaseEl);
    probe.style.position = "absolute";
    probe.style.visibility = "hidden";
    probe.style.whiteSpace = "nowrap";
    probe.style.fontFamily = cs.fontFamily;
    probe.style.fontSize = cs.fontSize;
    probe.style.fontWeight = cs.fontWeight;
    probe.style.fontStyle = cs.fontStyle;
    probe.style.letterSpacing = cs.letterSpacing;
    probe.style.fontFeatureSettings = cs.fontFeatureSettings;
    document.body.appendChild(probe);
    let maxW = 0;
    for (const k of _phaseKeys) {
      probe.textContent = i18next.isInitialized ? i18next.t(k) : k;
      if (probe.offsetWidth > maxW) maxW = probe.offsetWidth;
    }
    probe.remove();
    const fontSizePx = parseFloat(cs.fontSize) || 16;
    phaseEl.style.minWidth = `${(maxW / fontSizePx).toFixed(3)}em`;
  };
  if (i18next.isInitialized) _recomputePhaseMinWidth();
  else i18next.on("initialized", _recomputePhaseMinWidth);
  i18next.on("languageChanged", _recomputePhaseMinWidth);

  window.addEventListener("dataZipProgress", ((e: CustomEvent) => {
    if (!isDynamicMap(app.getMap()) || bakedViewActive) return;
    loadingProgress.update('download', e.detail?.percentage);
  }) as EventListener);

  window.addEventListener("biomeGenerationProgress", ((e: CustomEvent) => {
    if (!isDynamicMap(app.getMap()) || bakedViewActive) return;
    loadingProgress.update('generation', e.detail?.percentage);
  }) as EventListener);

  window.addEventListener("itemsGenerationProgress", ((e: CustomEvent) => {
    if (!isDynamicMap(app.getMap()) || bakedViewActive) return;
    loadingProgress.update('items', e.detail?.percentage);
  }) as EventListener);

  // TODO: probably most of this should be part of the "App" class, or the "App" class should be removed.
  // i'm not sure i'm happy with the abstraction

  globalApp = app;
  console.log(`[Noitamap] Active OSD drawer: ${(app.osd as any).drawer?.getType?.() ?? storedRenderer}`);

  // Helper to update the map selector button: shows the current map's full
  // label plus icon-only versions of its badges. Hover popovers on the badges
  // provide the full badge labels (same content as the dropdown items).
  const updateMapSelectorText = createMapSelectorRenderer(mapSelectorButton);
  // Set initial button text
  updateMapSelectorText(app.getMap());
  refreshMapSelectorDate(() => {
    updateMapSelectorText(app.getMap());
    updateMapLinkTranslations();
  });
  i18next.on('languageChanged', () => updateMapSelectorText(app.getMap()));

  // Chunk grid toggle
  initChunkGrid(app.osd.viewer);
  const chunkGridToggler = document.getElementById("chunkGridToggler") as HTMLInputElement | null;
  if (chunkGridToggler) {
    chunkGridToggler.checked = isChunkGridVisible();
    if (chunkGridToggler.checked) showChunkGrid(true);
    chunkGridToggler.addEventListener("change", () => showChunkGrid(chunkGridToggler.checked));
  }

  // Sideworld overlay toggle — QLC map only.
  initSideworld(app.osd.viewer);
  const sideworldToggler = document.getElementById("sideworldToggler") as HTMLInputElement | null;
  const sideworldLabel = document.querySelector('label[for="sideworldToggler"]') as HTMLElement | null;
  const syncSideworldButton = () => {
    const available = mapHasSideworld(app.getMap());
    sideworldToggler?.classList.toggle("d-none", !available);
    sideworldLabel?.classList.toggle("d-none", !available);
    if (!available && sideworldToggler) sideworldToggler.checked = false;
  };
  if (sideworldToggler) {
    sideworldToggler.addEventListener("change", async () => {
      // The overlay reports what actually happened: if the tile source fails
      // to load, the checkbox must not stay lit claiming it is showing.
      const shown = await toggleSideworld(sideworldToggler.checked);
      sideworldToggler.checked = shown;
      // The toggle is the last button in the group, so its visibility changes
      // which labels are the group's rounded ends.
      roundVisibleOverlayGroupEdges();
    });
  }
  syncSideworldButton();
  let sideworldMap = app.getMap();
  app.on("state-change", () => {
    const map = app.getMap();
    if (map === sideworldMap) return;
    sideworldMap = map;
    // Switching maps re-opens the viewer, destroying every tiled image, so the
    // overlay's own flag has to be cleared alongside the button.
    if (!mapHasSideworld(app.getMap())) resetSideworld();
    syncSideworldButton();
  });

  let initialSearchQuery = urlState.query;
  let initialTargetPoiId = urlState.targetPoiId;

  // Pre-populate and trigger the search right away so user sees skeletons
  if (initialSearchQuery && _unifiedSearch) {
    setTimeout(() => {
        if (initialSearchQuery && _unifiedSearch) {
           _unifiedSearch.triggerSearch(initialSearchQuery);
        }
    }, 500);
  }

  // Static map POI link sharing: pan to URL-encoded coordinates when map is not dynamic
  if (initialTargetPoiId && !isDynamicMap(openedMap)) {
    const capturedStaticPoiId = initialTargetPoiId;
    const contextIsCurrent = guardPOICardContext();
    initialTargetPoiId = undefined;
    setTimeout(() => {
      if (!contextIsCurrent()) return;
      // st-X_Y format produced by the search result selector
      const match = capturedStaticPoiId.match(/^st-(-?[\d.]+)_(-?[\d.]+)$/);
      if (match) {
        const x = parseFloat(match[1]);
        const y = parseFloat(match[2]);
        app.osd.viewport.panTo(new (OpenSeadragon as any).Point(x, y), false);
      }
    }, 500);
  }

  // Apply canvas background from URL
  if (urlState.canvas) {
    app.setBackground(urlState.canvas);
  }

  // Apply overlays from URL
  if (urlState.overlays && urlState.overlays.length > 0) {
    for (const overlayKey of urlState.overlays) {
      const toggler = document.querySelector(
        `input.overlayToggler[data-overlay-key="${overlayKey}"]`,
      ) as HTMLInputElement | null;
      if (toggler && !toggler.disabled) {
        toggler.checked = true;
        showOverlay(overlayKey, true);
      }
    }
  }

  // Initialize auth UI in navbar (at the end of the button container)
  const authContainer = document.createElement("div");
  authContainer.id = "auth-container";
  // Find the container div that holds all the buttons
  const buttonContainer = document.querySelector(".navbar-controls");
  if (buttonContainer) {
    buttonContainer.appendChild(authContainer);
  }
  new AuthUI(authContainer);

  // The URL is intentionally rounded for sharing. Keep the actual camera and
  // overlay switches when leaving this tab for authentication.
  authService.registerLoginPreparation('map', () => {
    const center = app.osd.viewport.getCenter(true);
    const view = { x: center.x, y: center.y, zoom: app.osd.viewport.getZoom(true) };
    const overlays = getEnabledOverlays();
    updateURL({ map: app.getMap(), pos: view });
    updateURLWithOverlays(overlays);
    updateURLWithSidebar(!!(document.querySelector('.drawing-sidebar.open')
      || document.querySelector<HTMLInputElement>('#drawToggleBtn')?.checked));
    return { version: 1, map: app.getMap(), view, overlays, canvas: parseURL().canvas ?? 'map' };
  });
  const returnedMap = authService.getLoginReturnState('map');
  if (returnedMap) {
    const saved = returnedMap.data as { version?: number; map?: string; view?: { x: number; y: number; zoom: number }; overlays?: string[]; canvas?: string };
    if (saved?.version === 1 && saved.map === app.getMap() && saved.view
      && [saved.view.x, saved.view.y, saved.view.zoom].every(Number.isFinite) && saved.view.zoom > 0) {
      app.osd.setZoomPos(saved.view);
      if (Array.isArray(saved.overlays)) {
        document.querySelectorAll<HTMLInputElement>('input.overlayToggler').forEach(toggler => {
          const key = toggler.dataset.overlayKey;
          if (!key || toggler.disabled) return;
          toggler.checked = saved.overlays!.includes(key);
          showOverlay(key as any, toggler.checked);
        });
      }
      if (saved.canvas === 'map' || saved.canvas === 'black' || saved.canvas === 'white') app.setBackground(saved.canvas);
    }
    authService.completeLoginReturnState('map', returnedMap.id);
  }

  navbarBrandElement.addEventListener("click", (ev) => {
    ev.preventDefault();
    app.home();
  });

  // create unified search
  const unifiedSearch = UnifiedSearch.create({
    currentMap: app.getMap(),
    form: searchForm,
    initialFilters: urlState.filters,
    getTelescopeSearchUrl: query => poiContextReady
      ? telescopeSearchUrl(query, getCurrentDynamicSeed()) : undefined,
  });

  // Store global reference for translation updates
  globalUnifiedSearch = unifiedSearch;
  _unifiedSearch = unifiedSearch;

  // Track the search string in the URL on typing
  unifiedSearch.searchInput.addEventListener("input", debounce(300, (ev: Event) => {
    updateURLWithSearch((ev.target as HTMLInputElement).value, unifiedSearch.activeFilters);
  }));

  // Track filter changes
  document.addEventListener("change", (ev: Event) => {
    if (ev.target instanceof HTMLInputElement && ev.target.matches('#unifiedSearchFilterBox input[type="checkbox"][data-filter]')) {
      updateURLWithSearch(unifiedSearch.searchInput.value, unifiedSearch.activeFilters);
    }
  });

  // ── Dynamic map setup ─────────────────────────────────────────────────────
  // Tracks seed from the last dynamic map session so returning to dynamic map
  // can restore it (priority: URL param > last session seed > daily).
  const sessionSeeds = new Map<MapName, { seed: number; daily: boolean; ngPlus: number }>();
  // Pending seed set via setSeedParams before the map has switched to dynamic
  let pendingDynamicSeed: number | null = null;
  let drawingDailyRequest: { run?: Promise<GenerationResult | null> } | undefined;

  let reportHighlights: ReportMapHighlights | null = null;
  let reportMapLoading = false;
  app.osd.addHandler('terrain-camera-pending', ({ pending }: { pending: boolean }) => {
    // A large pan can leave the saved camera while the live GPU is linking.
    // Keep the new seed's own progress and all search state independent.
    if (isDynamicMap(app.getMap()) && !reportMapLoading)
      loadingIndicator.style.display = pending ? "block" : "none";
  });
  let dynamicRequestPending = false;
  const assetWarmup = scheduleMapAssetWarmup(osd, () => reportMapLoading || dynamicRequestPending, {
    dailyView: () => {
      if (app.getMap() !== 'dynamic-main-branch' || getCompletedDynamicSeed() === null) return;
      if (bakedViewActive) return 'baked';
      if (getCurrentIsDaily()) return 'live';
    },
    warm: async (signal, view) => {
      if (view === 'baked') {
        const { warmGenerationWorker } = await import('./telescope/telescope-adapter');
        await warmGenerationWorker(signal);
      }
    },
  });
  if (!isDynamicMap(openedMap)) setTimeout(refreshVisitedBakes, 4000);
  let poiContextReady = false;
  let initialTargetSeedStarted = false;
  let spawnSharing: ReturnType<typeof createCreatureSpawnSharing> | undefined;
  app.osd.addHandler('map-change-start', (event: { mapName?: string }) => {
    allowAnnouncements(false);
    if (isDynamicMap(app.getMap()) && event.mapName !== app.getMap()) {
      dynamicRequestPending = false;
      beginDynamicRequest();
      cancelPendingDynamicTerrain();
    }
    setDynamicUIBusy(false);
    loadingProgress.cancel();
    initialTargetPoiId = undefined;
    spawnSharing?.dismiss();
    poiContextReady = false;
    spawnSharing?.setMapReady(false);
    clearCreatureSpawnBiomeFocus(osdRootElement);
    reportHighlights?.clear(false);
    resetPOICardContext(app.osd);
  });
  let stagedSearch: { source: DynamicPOI[]; skip: boolean; filtered: DynamicPOI[] } | undefined;
  const searchPOIs = (pois: DynamicPOI[], skip: boolean) => skip
    ? pois.filter(p => p.type !== "entity" && p.type !== "enemies" && p.type !== "props")
    : pois;
  const dynamicOpts = {
    get gameMode() { return dynamicGameMode(app.getMap()); },
    get ngPlus() { return ngPlusForMap(app.getMap(), new URLSearchParams(location.search).get("ng")); },
    viewer: app.osd,
    onSeedFocus: () => {
      if (!dynamicRequestPending && !bakedViewActive && app.getMap() === 'dynamic-main-branch')
        prepareSeedEntry(app.osd, false);
    },
    onSeedEdit: (seed: number, bulk: boolean) => {
      if (dynamicRequestPending || app.getMap() !== 'dynamic-main-branch') return;
      prepareSeedEntry(app.osd, bakedViewActive, seed, bulk);
      return () => cancelEditedSeed(app.osd);
    },
    onRequestStateChange: (pending: boolean) => {
      dynamicRequestPending = pending;
      allowAnnouncements(!pending && poiContextReady && getCompletedDynamicSeed() !== null);
      setDynamicUIBusy(pending, true);
      if (pending) {
        bakedViewActive = false;
        loadingProgress.start();
      } else {
        if (stagedSearch) {
          unifiedSearch.discardPreparedPOIs();
          stagedSearch = undefined;
        }
        // A successful renderer may still owe its final marker event.
        // A failed request has no remaining owner for the strip.
        if (getCompletedDynamicSeed() === null) {
          osd.releaseOpeningBackground?.();
          loadingProgress.cancel();
        } else loadingProgress.settle();
      }
      assetWarmup.changed();
    },
    onGenerationCacheHit: () => loadingProgress.restoreGeneration(),
    onMapReplacementStart: () => {
      unifiedSearch.discardPreparedPOIs();
      stagedSearch = undefined;
      poiContextReady = false;
      spawnSharing?.setMapReady(false);
      clearCreatureSpawnBiomeFocus(osdRootElement);
      // The original URL target belongs to the first requested generation only.
      if (initialTargetSeedStarted) { initialTargetPoiId = undefined; spawnSharing?.dismiss(); }
      initialTargetSeedStarted = true;
      reportHighlights?.clear(false);
      resetPOICardContext(app.osd);
    },
    onLoadingChange: (isLoading: boolean) => {
      reportMapLoading = isLoading;
      assetWarmup.changed();
      if (isLoading) {
        poiContextReady = false;
        spawnSharing?.setMapReady(false);
        clearCreatureSpawnBiomeFocus(osdRootElement);
        reportHighlights?.clear(false);
        resetPOICardContext(app.osd);
      }
      loadingIndicator.style.display = isLoading ? "block" : "none";
      if (isLoading) {
        loadingProgress.show();
        unifiedSearch.setIndexingState('indexing');
      }
    },
    onSeedResolved: (seed: number, isDaily: boolean) => {
      setDynamicUISeed(seed, isDaily, true);
      updateMapSelectorText(app.getMap());
      sessionSeeds.set(app.getMap(), { seed, daily: isDaily, ngPlus: dynamicOpts.ngPlus });
    },
    onPreparePOIs: (pois: DynamicPOI[], world?: string, labels?: CompiledLabels) => {
      const skip = isSkipCreatures(), filtered = searchPOIs(pois, skip);
      unifiedSearch.prepareDynamicPOIs(filtered, world, skip ? undefined : labels);
      stagedSearch = { source: pois, skip, filtered };
    },
    onPOIsReady: (pois: DynamicPOI[]) => {
      restorePOICardContext(app.osd);
      poiContextReady = true;
      spawnSharing?.setMapReady(true);
      // Keep the full unfiltered list for stats (Seed Report counts creatures
      // regardless of the perf-mode "skip creatures" toggle).
      _allDynamicPOIs = pois;
      // Honour the "Don't add creatures" toggle in search too. Inner items
      // unwrapped from "enemies"/"props" containers carry type "entity" and
      // would otherwise still surface in search even though the map filter
      // hides them. Bosses use boss_* types and pass through.
      const skip = isSkipCreatures();
      const filtered = stagedSearch?.source === pois && stagedSearch.skip === skip
        ? stagedSearch.filtered : searchPOIs(pois, skip);
      stagedSearch = undefined;
      _currentDynamicPOIs = filtered;
      const generation = getLastGenerationResult();
      unifiedSearch.setDynamicPOIs(filtered, generation?.poiCacheKey ?? generation?.worldCacheKey);
      unifiedSearch.setIndexingState('ready');
      // If we had a search query, trigger it now that dynamic POIs are indexed
      if (initialSearchQuery) {
        unifiedSearch.triggerSearch(initialSearchQuery);
        initialSearchQuery = undefined;
      }
      // If we had a target POI ID to share, open its tooltip.
      // Capture the value NOW before clearing it — the deferred sidebar wait
      // must not make the callback observe undefined.
      if (initialTargetPoiId) {
        const capturedPoiId = initialTargetPoiId;
        const contextIsCurrent = guardPOICardContext();
        initialTargetPoiId = undefined;
        // If the URL also requested the seed-report sidebar (?sr=1), wait a
        // brief moment for it to mount + open before triggering the tooltip
        // pan — otherwise the cinematic pan would compute its sidebar offset
        // before the sidebar is visible and the POI ends up behind the panel.
        const waitForSidebar = async (): Promise<void> => {
          const urlState = parseURL();
          if (!urlState.seedReportOpen) return;
          for (let i = 0; i < 30; i++) {
            const el = document.querySelector<HTMLElement>('#seed-report-v3.open, #seed-report-sidebar.open');
            if (el && el.classList.contains("open")) return;
            await new Promise((r) => setTimeout(r, 100));
          }
        };
        waitForSidebar().then(() => {
          if (contextIsCurrent() && poiContextReady && isDynamicMap(app.getMap()))
            openTooltipForPOI(capturedPoiId, app.osd, { owner: 'map', sharedLink: true });
        });
      }
    },
  };

  /** Explicit seed/daily URL → last session seed → today's daily. */
  async function runDynamicMapWithPriority(): Promise<void> {
    const urlState = parseURL();
    const saved = sessionSeeds.get(app.getMap());
    if (urlState.seed !== undefined) {
      // Daily-mode share links are pinned to their explicit seed too.
      await runDynamicMap(urlState.seed, !!urlState.dailySeed, dynamicOpts);
    } else if (!urlState.dailySeed && saved) {
      // Restore the last seed the user was viewing
      if (app.getMap() === NG_PLUS_MAP && !new URLSearchParams(location.search).has("ng")) updateURLWithNGPlus(saved.ngPlus);
      updateURLWithSeed(saved.seed, saved.daily);
      await runDynamicMap(saved.seed, saved.daily, dynamicOpts);
    } else {
      // Fall back to daily seed resolution
      await runDynamicMapFromURL(dynamicOpts);
    }
  }

  createDynamicUI(dynamicOpts, classicLocked);
  if (isDynamicMap(openedMap)) {
    const seed = urlState.seed ?? (dynamicOpts.gameMode === 'nightmare' ? NIGHTMARE_DEFAULT_SEED : getCachedDailySeed());
    if (seed !== null) setDynamicUISeed(seed, !!initialDaily || !!urlState.dailySeed);
  }
  updateDynamicUIVisibility(app.getMap());

  // Helper to rebuild/update search, markers, and sidebar when active unlock descriptor changes
  const refreshActiveVariant = async () => {
    const seed = getCurrentDynamicSeed();
    if (seed === null) return;
    const activeDesc = getActiveDescriptor();
    const primary = primaryDescriptor();
    const isDaily = getCurrentIsDaily();

    let result: GenerationResult | null = null;
    if (activeDesc === primary) {
      result = getLastGenerationResult();
    } else {
      result = getAltResult(activeDesc, seed);
    }

    if (!result) {
      if (unifiedSearch) {
        unifiedSearch.setIndexingState("indexing");
      }
      return;
    }

    // Update POI lists
    const flat = getAllPOIsFlat(result);
    _allDynamicPOIs = flat.map((p) => ({
      ...p,
      id: (p as any).id,
      name: buildPOIName(p),
    }));
    const filtered = isSkipCreatures()
      ? _allDynamicPOIs.filter((p) => p.type !== "entity" && p.type !== "enemies" && p.type !== "props")
      : _allDynamicPOIs;
    _currentDynamicPOIs = filtered;

    // Update search index
    if (unifiedSearch) {
      unifiedSearch.setDynamicPOIs(_currentDynamicPOIs);
      unifiedSearch.setIndexingState("ready");
      unifiedSearch.updateSearchResults();
    }

    // Determine unlocks list to pass to rebuildAltLayers
    const descriptorToUnlocks = (desc: UnlockDescriptor): string[] | null => {
      if (desc === "all") return null;
      if (desc === "none") return [];
      // desc === "mod": defer to the URL/localStorage decoder so the `all` /
      // `none` shorthand tokens never get parsed as base64.
      return getUnlocksFromURL();
    };
    const unlocksList = descriptorToUnlocks(activeDesc);

    // Rebuild marker tiled image layer + orb overlays
    rebuildAltLayers(app.osd, result, unlocksList, isDaily);
  };

  const refreshSuns = (seed: number, previousView: string) => {
    if (dynamicRequestPending || !poiContextReady || getCompletedDynamicSeed() !== seed) return false;
    // Reading the new mod URL can reset an all/none view to mod. In that
    // case restore the primary markers too, even if its index was pending.
    const active = getActiveDescriptor();
    if (!getCurrentIsDaily() && active !== primaryDescriptor()) return false;
    if (active === previousView && unifiedSearch.getIndexingState() !== "ready") return false;
    if (!setSunUnlocks(getActiveSunUnlocks(), seed)) return false;
    if (active !== previousView) void refreshActiveVariant();
    else unifiedSearch.forceRefresh();
    return true;
  };

  const renderModMap = async (previousView?: string) => {
    const previous = getLastGenerationResult();
    const result = await runDynamicMapFromURL(dynamicOpts);
    if (!result || result !== previous || result !== getLastGenerationResult()
        || getCompletedDynamicSeed() !== result.seed) return;
    // A same-generation return from ?u=all or ?u=none republishes the
    // primary search data but retains the previous view's marker layer.
    setSunUnlocks(getActiveSunUnlocks(), result.seed);
    const active = getActiveDescriptor();
    if (previousView !== undefined && previousView !== active && active === primaryDescriptor()) {
      const unlocks = active === "all" ? null : active === "none" ? [] : getUnlocksFromURL();
      await rebuildAltLayers(app.osd, result, unlocks, getCurrentIsDaily());
    }
  };

  onActiveDescriptorChange(() => {
    // Suns do not depend on the alternate loot scan being ready.
    setSunUnlocks(getActiveSunUnlocks());
    refreshActiveVariant();
  });

  onAltReady((descriptor, seed) => {
    // Unused variants must not remove/re-add the already visible POI layer.
    if (seed === getCurrentDynamicSeed() && descriptor === getActiveDescriptor()) {
      refreshActiveVariant();
    }
  }, true); // register as persistent listener

  // Expose hooks for the pro bundle via window.__noitamap
  const proHooks: NoitamapProHooks = {
    setDrawingMapOwnership,
    i18next,
    authService,
    createProGiftControls,
    osd: app.osd as unknown as OpenSeadragon.Viewer,
    osdElement: osdRootElement,
    getMapSurface: () => {
      const drawer = app.osd.viewer.drawer;
      return drawer?.canvas ? { canvas: drawer.canvas as HTMLCanvasElement, draw: mapSurfaceSnapshot(drawer) } : undefined;
    },
    getMap: () => app.getMap(),
    setMap: (mapName: string) => classicLocked ? Promise.resolve() : app.setMap(asMapName(mapName) ?? (mapName as any)),
    updateURLWithSidebar,
    urlState: { sidebarOpen: urlState.sidebarOpen, canvas: urlState.canvas, seed: urlState.seed },
    getBakedSageSnapshot: () => getLastGenerationResult()?.sage,
    getReportInventorySnapshot: () => getLastGenerationResult()?.reportInventory,
    getSeedParams: () => ({ seed: getCurrentDynamicSeed() ?? undefined, isDaily: getCurrentIsDaily() }),
    getDailyComparisonTarget: () => {
      if (dynamicOpts.gameMode === "nightmare") return null;
      const seed = getCurrentDynamicSeed();
      return seed === null ? null : getCachedDailyComparisonTarget(seed);
    },
    getDailySeedIdentity: () => {
      if (dynamicOpts.gameMode === "nightmare") return null;
      const seed = getCurrentDynamicSeed();
      // Daily generation mode also applies to historical seeds. Only the
      // current published pointers establish today's/previous identity.
      return seed === null ? null : getCachedDailySeedIdentity(seed);
    },
    setSeedParams: (seed: number) => {
      if (classicLocked) return;
      updateURLWithSeed(seed, false);
      // Always update seed UI immediately
      setDynamicUISeed(seed, false);
      // Store as pending — may be used when map transitions to dynamic
      pendingDynamicSeed = seed;
      sessionSeeds.set(app.getMap(), { seed, daily: false, ngPlus: dynamicOpts.ngPlus });
      if (isDynamicMap(app.getMap())) {
        runDynamicMap(seed, false, dynamicOpts).catch((e) => console.error("[Noitamap] Dynamic map rebuild failed:", e));
      }
    },
    openTodaysDaily: async () => {
      if (classicLocked) return false;
      const url = new URL(window.location.href);
      url.searchParams.delete('se');
      url.searchParams.delete('seed');
      url.searchParams.delete('nb');
      url.searchParams.set('ds', '1');
      window.history.replaceState(window.history.state, '', url);
      pendingDynamicSeed = null;
      if (app.getMap() === 'dynamic-main-branch') {
        return !!await runDynamicMapFromURL(dynamicOpts, true);
      }
      // The ordinary map-change handler starts exactly one Daily request.
      // Wait for it before the drawing importer publishes its shapes.
      const request: { run?: Promise<GenerationResult | null> } = {};
      drawingDailyRequest = request;
      try {
        await app.setMap('dynamic-main-branch');
        return !!(request.run && await request.run);
      } finally {
        if (drawingDailyRequest === request) drawingDailyRequest = undefined;
      }
    },
    setBackground: (type: "map" | "black" | "white") => {
      app.setBackground(type);
      updateURLWithCanvas(type);
    },
    setSearchMap: (mapName: string) => {
      if (classicLocked) return;
      if (_unifiedSearch) _unifiedSearch.currentMap = mapName as any;
    },
    onMapChange: (callback: (mapName: string) => void) => {
      mapChangeCallbacks.push(callback);
    },
    getEnabledOverlays,
    overlayToShort: (key: string) => overlayToShort(key as any),
    showOverlay: (key: string, show: boolean) => {
      const toggler = document.querySelector(
        `input.overlayToggler[data-overlay-key="${key}"]`,
      ) as HTMLInputElement | null;
      if (toggler) {
        toggler.checked = show;
      }
      showOverlay(key as any, show);
      updateURLWithOverlays(getEnabledOverlays());
    },
    getDynamicPOIs: () => _currentDynamicPOIs,
    /**
     * Available POI inventory (no skip-creatures filter applied). Expanded
     * contents and boss rewards appear once; isBossReward distinguishes
     * guaranteed loot from Sage's natural-only baseline. Parent preview arrays
     * are display metadata, not additional inventory. Comparison seeds agree.
     */
    getAllDynamicPOIs: () => _allDynamicPOIs,
    isSpoilerFree: () => isSpoilerFree(),
    isBakedSeed: () => isBakedSeedView(),
    isLightMode: () => isLightMode(),
    isSkipCreatures: () => isSkipCreatures(),
    onSpoilerFreeChange: (cb: (enabled: boolean) => void) => onSpoilerFreeChange(cb),
    setAlchemyActive: (active: boolean) => _unifiedSearch?.setAlchemyActive(active),
    getIndexingState: () => _unifiedSearch?.getIndexingState() ?? "idle",
    onIndexingStateChange: (cb: (s: "idle" | "indexing" | "ready") => void) => {
      _unifiedSearch?.onIndexingStateChange(cb);
    },
    getMaterialInfo: (id: string) => getMaterialInfo(id),
    primeMaterialInfo: () => primeMaterialInfo(),
    getFlatPOIsForSeed: async (seed: number) => {
      // Cache-only lookup first. We intentionally do NOT generate here - that
      // has telescope-wide side effects (setUnlocks, biome data, pixel scene
      // cache writes) which can disturb the currently-rendered map.
      try {
        const cached = await getCachedGeneration(dailyCacheKey(seed));
        if (cached?.poisByPW) {
          if (isLightMode()) limitMainWorldPOIs(cached);
          return getAllPOIsFlat(cached);
        }
        if (dynamicOpts.gameMode === "nightmare" || getCurrentNGPlus() > 1) return null;
        // The comparison target is ALWAYS a daily seed, whose POIs are already
        // baked + served as generation.json by the CI pipeline. Fetch them
        // directly (instant) instead of regenerating client-side. Try today's
        // and yesterday's worker origins; fetchBakedGeneration validates the
        // seed, so a mismatch just falls through.
        const { fetchBakedGeneration } = await import("./telescope/baked-generation");
        const worlds: ("left" | "middle" | "right")[] = isLightMode() ? ["middle"] : ["left", "middle", "right"];
        const prefixes = getCurrentNGPlus() === 1 ? ['ng-plus-daily','ng-plus-previous-daily'] as const : ['daily','previous-daily'] as const;
        for (const prefix of prefixes) {
          let revision: string | undefined;
          if (getCurrentNGPlus() === 1) {
            const { probeBakedDZIs } = await import('./telescope/baked-dzi-loader');
            const probe = await probeBakedDZIs(prefix, seed);
            if (!probe.baked) continue;
            revision = probe.renderId;
          }
          const gen = await fetchBakedGeneration(prefix, worlds, seed, revision,
            { includesCaptureEdges: getCurrentNGPlus() === 1 }).catch(() => null);
          if (gen?.poisByPW) {
            if (isLightMode()) limitMainWorldPOIs(gen);
            return getAllPOIsFlat(gen);
          }
        }
        return null;
      } catch (e) {
        console.warn("[Noitamap] getFlatPOIsForSeed failed:", e);
        return null;
      }
    },
    requestSeedStats: async (seed: number) => {
      // Background-generate + cache a comparison seed's POIs so a subsequent
      // getFlatPOIsForSeed hits. The comparison target is always a daily seed
      // (all-unlocked). Safe to call after the live map is ready.
      try {
        return await ensureSeedCached(seed, true);
      } catch (e) {
        console.warn("[Noitamap] requestSeedStats failed:", e);
        return false;
      }
    },
    // Blob URL for a wand's sprite (first frame, atlas or data.zip). Used by the
    // pro seed-report to draw wand icons — wands are procedural, so there's no
    // static asset the pro bundle could reference on its own.
    // Reuse the real atlas/material tint and canonical names for report loot,
    // instead of raw item ids or guesses at public asset filenames.
    getPOIPreview: async (poi) => ({
      name: getPOIDisplayName(poi),
      iconUrl: await getPOISpriteFirstFrame(poi),
    }),
    getPOIBiome: (poi) => {
      const seed = getCurrentDynamicSeed();
      const descriptor = getActiveDescriptor();
      const generation = descriptor === primaryDescriptor() ? getLastGenerationResult()
        : seed === null ? null : getAltResult(descriptor, seed);
      return getPOIBiomeDescription(poi, generation?.seed === seed ? generation : null);
    },
    getWandIconUrl: async (sprite: string): Promise<string | null> => {
      try {
        return await getPOISpriteFirstFrame({ type: "wand", sprite });
      } catch (e) {
        console.warn("[Noitamap] getWandIconUrl failed:", e);
        return null;
      }
    },
    setReportHighlights: (targets, options) => {
      const state = authService.getState();
      if (!poiContextReady || reportMapLoading || !state.authenticated || !state.isSubscriber || isSpoilerFree() || !isDynamicMap(app.getMap())) {
        targets = [];
        options = { ...options, restore: false };
      }
      if (targets.length) reportHighlights ??= new ReportMapHighlights(app.osd.viewer);
      reportHighlights?.setTargets(targets, options);
    },
    getReportMapView: () => {
      const previewOrigin = reportHighlights?.getReturnView();
      if (previewOrigin) return previewOrigin;
      const center = app.osd.viewport.getCenter(true), zoom = app.osd.viewport.getZoom(true);
      return center && [center.x, center.y, zoom].every(Number.isFinite) && zoom > 0
        ? { x: center.x, y: center.y, zoom } : null;
    },
    restoreReportMapView: view => {
      if (!poiContextReady || !isDynamicMap(app.getMap())) return;
      reportHighlights ??= new ReportMapHighlights(app.osd.viewer);
      reportHighlights.restoreView(view);
    },
    setHighValuePredicate: (pred: ((poi: any) => boolean) | null) => {
      Promise.resolve().then(() => {
        applyHighValueOverlays(pred);
      });
    },
    closePOICard,
    openReportPOICard: (poiId, opts) => {
      if (!poiContextReady || !isDynamicMap(app.getMap())) { opts.onClose(); return; }
      if (!opts.preserveReportHighlights) reportHighlights?.clear(false);
      reportHighlights ??= new ReportMapHighlights(app.osd.viewer);
      try {
        openTooltipForPOI(poiId, app.osd, { ...opts, owner: 'report',
          reportReturn: { label: opts.returnLabel, onClose: opts.onClose } });
      } catch (error) {
        closePOICard({ reportOnly: true });
        throw error;
      }
    },
    openPOIById: (poiId: string, opts?: { sidebarRightPx?: number; preserveReportHighlights?: boolean; fallbackX?: number; fallbackY?: number; fallbackPoi?: any; owner?: 'report' }) => {
      if (!poiContextReady || !isDynamicMap(app.getMap())) return;
      if (!opts?.preserveReportHighlights) reportHighlights?.clear(false);
      if (opts?.owner === 'report') reportHighlights ??= new ReportMapHighlights(app.osd.viewer);
      openTooltipForPOI(poiId, app.osd, { ...opts, owner: opts?.owner ?? 'map' });
    },
    showGetProModal: () => {
      AuthUI.showGetProModal();
    },
    triggerPillarSearch: (
      query: string,
      note?: { text: string; telescopeUrl: string },
      filter?: string,
      resultNotice?: string,
      rebuild?: () => string,
    ) => {
      if (!_unifiedSearch) return;
      // Swap the active category filters for the one matching this link's
      // target (or clear them) BEFORE searching, so results aren't hidden by a
      // filter left over from a previous pillar link.
      _unifiedSearch.setCategoryFilter(filter);
      // triggerSearch* set explicitShowRequested, so the results overlay opens
      // via the setResults/setNoResults wrappers without a stale-input search.
      if (note) _unifiedSearch.triggerSearchWithFallback(query, note, resultNotice, rebuild);
      else _unifiedSearch.triggerSearch(query);
      updateURLWithSearch(query, _unifiedSearch.activeFilters);
    },
  };
  window.__noitamap = proHooks;

  // Advertise lazy-feature support; cached older Pro bundles remain compatible.
  proHooks.proFeatureAPI = 1;
  const loadProBundle = createProLoader(proHooks);
  const loadDrawing = async (): Promise<boolean> => {
    if (!await loadProBundle('drawing')) {
      if (authService.getLoginReturnState('drawing')) {
        window.alert(i18next.t('auth.workspaceRestoreFailed', 'Could not restore your drawing workspace. Reload to try again.'));
      }
      return false;
    }
    if (authService.getLoginReturnState('drawing')) {
      try {
        if (!proHooks.restoreDrawingLoginState) throw new Error('Drawing bundle cannot restore the login workspace');
        await proHooks.restoreDrawingLoginState();
      } catch (error) {
        console.error('[Auth] Drawing workspace restoration failed:', error);
        window.alert(i18next.t('auth.workspaceRestoreFailed', 'Could not restore your drawing workspace. Reload to try again.'));
        return false;
      }
    }
    return true;
  };

  // Expose a pro-load requester so non-pro search components (AP/LC buttons)
  // can trigger pro loading after an auth check.
  (proHooks as any).requestProLoad = loadProBundle;

  // Initialize Drawing UI (Brush Button)
  installProNavbarDismissal();
  // This handles the "Get Pro" modal for unauthed users and loads the pro bundle for subscribers
  const drawingUI = new DrawingUI(authContainer, {
    onEnableDrawing: loadDrawing,
  });

  // Seed Report toggle button — sits next to the drawing toggle.
  // Auto-loads the Pro bundle on first click. The bundle renders the subscriber
  // tools or the existing locked/skeleton views from the resolved auth state.
  let setSeedReportAvailable: ReturnType<typeof createSeedReportButton>;
  {
    const drawingWrap = document.getElementById("drawing-ui-wrapper");
    if (drawingWrap) {
      setSeedReportAvailable = createSeedReportButton(drawingWrap, {
        available: isDynamicMap(app.getMap()), loadProBundle: () => loadProBundle("report"),
      });
      createGuessrButton(drawingWrap);
    }
  }

  // Finalize the toolbar order after all runtime controls have been inserted.
  placeBiomeBoundariesButton();
  placeToolbarMenusLast();

  // Initialize Drop Overlay
  setupDropOverlay(i18next, () => loadProBundle("drawing"));

  // Dynamically load the pro bundle when URL requests sidebar (auth check handled inside pro bundle)
  const drawingReturn = authService.getLoginReturnState('drawing');
  if (drawingReturn) {
    if ((drawingReturn.data as { sidebarOpen?: boolean })?.sidebarOpen) drawingUI.openFromURL();
    else void loadDrawing();
  } else if (!urlState.seedReportOpen || !isDynamicMap(app.getMap())) {
    if (urlState.sidebarOpen) drawingUI.openFromURL();
    else if (isDev && localStorage.getItem("noitamap-dev-drawing") === "1") loadProBundle("drawing");
  }

  // link to the app
  unifiedSearch.on("selected", (result: any) => {
    if (result.type === "spell") {
      // Fill the search box with the spell name without triggering new search
      unifiedSearch.setSearchValueWithoutTriggering(result.spell.name);
      // Hide the search overlay
      const overlay = document.getElementById("unifiedSearchResultsOverlay");
      if (overlay) {
        overlay.style.display = "none";
      }
      // Trigger overlays for the selected spell
      selectSpell(result.spell, app);
    } else {
      // Mirror the seed-report row behaviour: openTooltipForPOI handles the
      // cinematic pan AND opens the POI card once the pan settles. Pass the
      // POI itself as fallback so the card opens even if markerData hasn't
      // indexed this id for the current unlocks variant.
      const poiId = result.id;
      if (poiId && isDynamicMap(app.getMap())) {
        if (poiContextReady) {
          openTooltipForPOI(poiId, app.osd, {
            fallbackX: result.x,
            fallbackY: result.y,
            fallbackPoi: result,
            owner: 'map',
          });
        }
      } else {
        app.goto(result);
      }

      // Instantly update the URL to point to this selected POI
      if (result.id || (result.x != null && result.y != null)) {
         const pid = result.id || `st-${Math.round(result.x)}_${Math.round(result.y)}`;
         const url = new URL(window.location.href);
         url.searchParams.set("poi", pid);

         const qValue = unifiedSearch.getCurrentQuery();
         if (qValue) {
            url.searchParams.set("q", qValue);
         }
         reorderParams(url);
         window.history.replaceState({}, "", url.toString());
      }
    }
  });

  const debouncedUpdateURL = debounce(100, updateURL);
  const debouncedViewportNotify = debounce(300, () => unifiedSearch.notifyViewportChanged());

  // Pause search sorting during active interaction to keep map navigation smooth
  app.osd.addHandler("canvas-drag", () => {
     unifiedSearch.setInteracting(true);
     clearTargetPoiId();
  });
  app.osd.addHandler("canvas-scroll", () => {
     unifiedSearch.setInteracting(true);
     clearTargetPoiId();
  });
  app.osd.addHandler("canvas-drag-end", () => unifiedSearch.setInteracting(false));
  app.osd.addHandler("animation-finish", () => unifiedSearch.setInteracting(false));

  // Track previous map so state-change can detect transitions away from dynamic
  let lastKnownMap: string = app.getMap();
  let renderedMap: string | undefined;
  let modMapTransition = false;

  app.on("state-change", (state) => {
    // record map / position / zoom changes to the URL when they happen
    debouncedUpdateURL(state);
    // Re-sort search results by proximity to the new viewport position
    debouncedViewportNotify();

    // Clean up dynamic map state whenever we leave the dynamic map, regardless
    // of the trigger (nav click, pro-bundle import, setMap hook, etc.)
    if (lastKnownMap !== state.map && isDynamicMap(lastKnownMap)) {
      clearDynamicMap(app.osd);
      unifiedSearch.setDynamicPOIs([]);
      unifiedSearch.setIndexingState('idle');
    }
    if (lastKnownMap !== state.map && isDynamicMap(state.map) && !modMapTransition) {
      if (drawingDailyRequest) {
        const request = drawingDailyRequest;
        drawingDailyRequest = undefined;
        request.run = runDynamicMapFromURL(dynamicOpts, true);
        // Also handle failures if the caller's map transition was superseded.
        void request.run.catch(e => console.error('[Noitamap] Drawing Daily load failed:', e));
      } else if (pendingDynamicSeed !== null) {
        // A normal drawing import keeps its explicitly pinned seed.
        const seedToRun = pendingDynamicSeed;
        pendingDynamicSeed = null;
        runDynamicMap(seedToRun, false, dynamicOpts).catch((e) => console.error("[Noitamap] Dynamic map switch (pending seed) failed:", e));
      } else {
        // Priority: URL seed > last session seed > daily
        runDynamicMapWithPriority().catch((e) => console.error("[Noitamap] Dynamic map switch failed:", e));
      }
    }
    lastKnownMap = state.map;
    spawnSharing?.setMapReady(!isDynamicMap(state.map) || poiContextReady);

    // Camera frames still update URL/search above. Toolbar DOM and Bootstrap
    // instances only need work when the selected map actually changes.
    if (renderedMap === state.map) return;
    renderedMap = state.map;
    if (!isDynamicMap(state.map)) allowAnnouncements(true);
    setSeedReportAvailable?.(isDynamicMap(state.map));
    updateDynamicUIVisibility(state.map);
    updateMapSelectorText(state.map);

    const currentMapLink = document.querySelector(`#navLinksList [data-map-key='${state.map}']`);

    if (!(currentMapLink instanceof HTMLElement)) return;

    // Remove "active" class from any nav links that still have it
    document.querySelectorAll("#navLinksList .menu-item.active").forEach((el) => {
      el.classList.remove("active");
      el.removeAttribute("aria-current");
    });

    // Add "active" class to the nav-link identified by `mapName`
    currentMapLink.classList.add("active");
    currentMapLink.setAttribute("aria-current", "page");

  });

  const modNavigation = createModNavigation({
    href: () => window.location.href,
    getMap: () => app.getMap(),
    replaceURL: url => history.replaceState(history.state, '', url),
    setMap: async map => {
      if (app.getMap() === map) return;
      modMapTransition = true;
      try {
        for (const callback of mapChangeCallbacks) callback(map);
        await app.setMap(map);
        unifiedSearch.currentMap = map;
      } finally { modMapTransition = false; }
    },
    goto: pos => { app.osd.cancelNavigation(); app.osd.setZoomPos(pos); },
    updateSeed: (seed, daily) => {
      pendingDynamicSeed = null;
      const state = parseURL();
      if (state.map) sessionSeeds.set(state.map, { seed, daily, ngPlus: state.ngPlus ?? 0 });
      setDynamicUISeed(seed, daily);
    },
    currentUnlockView: getActiveDescriptor,
    refreshSuns,
    resetUnlocks: resetUnlocksForNavigation,
    closeCard: () => {
      initialTargetPoiId = undefined;
      spawnSharing?.dismiss();
      clearCreatureSpawnBiomeFocus(osdRootElement);
      reportHighlights?.clear(false);
      closePOICard();
    },
    renderDynamic: renderModMap,
    failed: error => console.error('[Noitamap] Mod navigation failed:', error),
  });
  registerTabHandoff(href => modNavigation.accept(href));
  // show/hide loading indicator — BUT suppress while on the dynamic map
  // because OSD keeps emitting loading-change(true) as it lazily loads the
  // many biome tile images, which would keep the spinner stuck.
  app.osd.onLoading((isLoading) => {
    if (isDynamicMap(app.getMap())) return;
    loadingIndicator.style.display = isLoading ? "block" : "none";
  });

  // respond to changes of map
  const mapLinksUL = prepareMapMenu(mapSelectorButton, () => app.getMap());
  mapLinksUL.addEventListener("click", (ev) => {
    if (classicLocked) { ev.preventDefault(); return; }
    if (!(ev.target instanceof HTMLElement)) return;

    const link = ev.target.closest(`.${NAV_LINK_IDENTIFIER}`);
    if (!link || !(link instanceof HTMLElement)) return;

    const newMap = link.dataset.mapKey;
    const mapName = asMapName(newMap);
    if (!mapName) {
      console.error(`Attempted to change to an unknown map: '${newMap}'`);
      return;
    }

    // Blur to restore hotkey focus to document
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }

    // Notify pro bundle about map change (drawing reset, etc.)
    for (const cb of mapChangeCallbacks) {
      cb(mapName);
    }

    // load the new map
    app.setMap(mapName);
    // set which map we're searching
    unifiedSearch.currentMap = mapName;
  });

  // manage css classes to show / hide overlays
  const handleOverlayToggle = (ev: Event) => {
    const target = ev.target;

    // not an input element
    if (!(target instanceof HTMLInputElement)) return;

    // not a checkbox
    if (target.getAttribute("type") !== "checkbox") return;

    // overlay isn't defined on this checkbox
    const overlayKey = asOverlayKey(target.dataset.overlayKey);
    if (!overlayKey) return;

    ev.stopPropagation();

    showOverlay(overlayKey, target.checked);

    // Update URL with current overlays state
    updateURLWithOverlays(getEnabledOverlays());
  };

  addEventListenerForId("overlay-selector", "click", handleOverlayToggle);
  addEventListenerForId("biome-boundaries-ui-wrapper", "click", handleOverlayToggle);

  // Dismiss any lingering popovers left over from a pre-reload state
  document.querySelectorAll('.popover').forEach((el: Element) => el.remove());

  // Initialize Bootstrap popovers (skip elements already initialised by
  // createDynamicUI / DrawingUI / UnifiedSearch to avoid the "Bootstrap
  // doesn't allow more than one instance per element" error).
  for (const el of document.querySelectorAll('[data-noitamap-popover]')) {
    if (!bootstrap.Popover.getInstance(el)) {
      new bootstrap.Popover(el);
    }
  }
  // Touch devices can't "un-hover", so hover/focus popovers stay stuck open —
  // one global pointerup listener makes them tap-to-dismiss (mobile only).
  installPopoverTouchDismiss();
  // The settings button uses data-bs-toggle="menu", so attach its popover
  // to the dropdown wrapper element.
  const perfModeBtn = document.getElementById("mapSettingsButton");
  const perfDropdownEl = document.getElementById("mapSettingsDropdown");
  if (perfDropdownEl && perfModeBtn) {
    const isPerfDropdownOpen = () =>
      perfModeBtn.getAttribute("aria-expanded") === "true" ||
      !!perfDropdownEl.querySelector(".menu.show");
    const showPerfPopover = () => {
      if (isPerfDropdownOpen()) return;
      bootstrap.Popover.getInstance(perfDropdownEl)?.show();
    };
    const hidePerfPopover = () => {
      bootstrap.Popover.getInstance(perfDropdownEl)?.hide();
    };
    perfDropdownEl.addEventListener("mouseenter", showPerfPopover);
    perfDropdownEl.addEventListener("mouseleave", hidePerfPopover);
    perfDropdownEl.addEventListener("focus", showPerfPopover);
    perfDropdownEl.addEventListener("blur", hidePerfPopover);

    perfModeBtn.addEventListener("show.bs.menu", hidePerfPopover);
    perfModeBtn.addEventListener("hidden.bs.menu", () => {
      perfDropdownEl.querySelectorAll('[data-noitamap-popover]').forEach((el: Element) => {
        bootstrap.Popover.getInstance(el)?.hide();
      });
    });

    // Bootstrap's outside-click dismiss doesn't fire reliably when the click
    // lands on the OpenSeadragon canvas (its pointer/mouse tracker swallows
    // the click event before it bubbles to document). Use capture-phase
    // listeners as a safety net so the menu and popover always dismiss.
    const closeOutside = (e: Event) => {
      const target = e.target as Node;
      const inDropdown = perfDropdownEl.contains(target);
      if (isPerfDropdownOpen() && !inDropdown) {
        bootstrap.Menu.getOrCreateInstance(perfModeBtn).hide();
      }
      if (!inDropdown && !perfDropdownEl.contains(target)) {
        hidePerfPopover();
      }
    };
    document.addEventListener("pointerdown", closeOutside, true);
    document.addEventListener("mousedown", closeOutside, true);
    document.addEventListener("click", closeOutside, true);
  }
  // Initialize Bootstrap tooltips
  for (const el of document.querySelectorAll('[data-bs-toggle="tooltip"]')) {
    new bootstrap.Tooltip(el);
  }

  // share button with toast notification (simple URL copy â€” pro bundle patches this for drawing share)
  // Global function to build a complete share URL including map overlays and dynamic seeds
  const getShareUrl = (poiId?: string) => {
    const url = new URL(window.location.href);
    const overlays = getEnabledOverlays();
    if (overlays.length > 0) {
      url.searchParams.set("o", overlays.map(overlayToShort).join(","));
    } else {
      url.searchParams.delete("o");
    }
    url.searchParams.delete("d");

    // Pin the seed even for daily mode: ds controls unlocks, not 'load today'.
    if (isDynamicMap(app.getMap())) {
      const seed = getCurrentDynamicSeed();
      const isDaily = getCurrentIsDaily();
      if (seed !== null) {
        url.searchParams.set("se", String(seed));
        if (app.getMap() === NG_PLUS_MAP) url.searchParams.set("ng", String(getCurrentNGPlus()));
        if (isDaily) url.searchParams.set("ds", "1");
        else url.searchParams.delete("ds");
      }
    }

    if (poiId) {
      url.searchParams.delete("px");
      url.searchParams.delete("py");
      url.searchParams.set("poi", poiId);
    }

    // Encode the active unlock view into the link so the recipient sees the
    // same wand/spell/chest contents. `mod` (base64url full list) is left
    // as-is: it's already in the URL from the in-game deeplink, and re-sharing
    // the mod payload is useful when the recipient wants to see the sender's
    // current progress.
    try {
      const desc = getActiveDescriptor();
      if (desc === "none") url.searchParams.set("u", "none");
      else if (desc === "all") url.searchParams.set("u", "all");
      // desc === "mod": preserve whatever `u=` value is already on the URL
    } catch { /* noop */ }
    reorderParams(url);
    return url.toString();
  };
  (window as any).getShareUrl = getShareUrl;

  // ─── Console command: main-path-only biome boundaries view ──────────────
  // Dev/power-user helper. Toggling re-applies inline styles on every
  // .biome-overlay-path so:
  //   - Main-path biomes stay visible at the same opacity as a hovered
  //     boundary (~0.75) so the "active path" reads clearly.
  //   - All non-main-path boundaries are hidden completely.
  // The overlay layer must already be enabled (the biome-boundaries toggle
  // in the sidebar / `bb` URL param) for this to do anything visible.
  let mainPathBoundariesOn = false;
  const applyMainPathBoundaries = () => {
    ensureBiomeBoundaries(osdRootElement);
    const paths = osdRootElement.querySelectorAll<SVGGElement>('.biome-overlay-path');
    paths.forEach((el) => {
      const slug = el.dataset.biomeSlug ?? '';
      const main = isMainPathBiome(slug);
      const svgPaths = el.querySelectorAll<SVGPathElement>('svg path');
      if (mainPathBoundariesOn) {
        if (main) {
          el.style.display = '';
          svgPaths.forEach((p) => {
            p.style.fillOpacity = '0.75';
            p.style.filter = '';
          });
        } else {
          el.style.display = 'none';
        }
      } else {
        // Restore defaults: clear inline overrides so CSS owns idle + hover
        // styling (.biome-overlay-path path in overlay-styles.css).
        el.style.display = '';
        svgPaths.forEach((p) => {
          p.style.fillOpacity = '';
          p.style.filter = '';
        });
      }
    });
  };
  (window as any).toggleMainPathBoundaries = (force?: boolean): boolean => {
    mainPathBoundariesOn = typeof force === 'boolean' ? force : !mainPathBoundariesOn;
    applyMainPathBoundaries();
    console.log(
      `[noitamap] main-path-only biome boundaries: ${mainPathBoundariesOn ? 'ON' : 'OFF'}` +
      (mainPathBoundariesOn
        ? ' — non-main-path boundaries hidden, main-path biomes shown at hover opacity.'
        : ' — restored to default styling.'),
    );
    return mainPathBoundariesOn;
  };
  // Re-apply whenever the overlay layer is rebuilt (map change, etc.).
  app.osd.addHandler('open', () => {
    if (mainPathBoundariesOn) setTimeout(applyMainPathBoundaries, 0);
  });

  const resolveSpawnRegions = (raw: string, mode: 'normal' | 'ng-plus' = 'normal') => {
    const dynamic = isDynamicMap(app.getMap());
    const generation = dynamic ? getLastGenerationResult() : null;
    // The existing boundary overlay describes the normal world layout.
    // Never use it to claim an NG+ location or navigate during replacement.
    const map = dynamic && !poiContextReady ? '' : app.getMap();
    return resolveCreatureSpawnBiomes(raw, map, mode === 'ng-plus' || generation?.isNGP ? 1 : generation?.ngPlus ?? 0);
  };
  const applySpawnRegions = (raw: string, frame: boolean, source?: HTMLElement): boolean => {
    // Check again at the actual application point, including asynchronous
    // shared-link restoration and stale card actions after signing out.
    if (!isProUser()) return false;
    const result = resolveSpawnRegions(raw);
    if (!result.supported || !result.bounds) return false;
    if (frame && (app.osd.canvas.clientWidth <= 96 || app.osd.canvas.clientHeight <= 96)) return false;
    if (!focusCreatureSpawnBiomes(result, osdRootElement)) return false;
    // Closing first restores a suspended report before measuring free map
    // space. Its focus/highlight restoration must precede this new view.
    if (source) dismissEnclosingPopup(source);
    if (frame) app.osd.cancelNavigation();
    reportHighlights?.clear(false);
    if (mainPathBoundariesOn) {
      mainPathBoundariesOn = false;
      applyMainPathBoundaries();
    }
    const toggler = document.querySelector<HTMLInputElement>('input.overlayToggler[data-overlay-key="biomeBoundaries"]');
    if (toggler) toggler.checked = true;
    showOverlay('biomeBoundaries', true);
    updateURLWithOverlays(getEnabledOverlays());
    const framed = !frame || frameCreatureSpawnBiomes(app.osd, result.bounds);
    if (!framed) clearCreatureSpawnBiomeFocus(osdRootElement);
    return framed;
  };

  const viewControls = assertElementById('map-view-controls', HTMLElement);
  const dismissSpawnView = () => {
    spawnSharing?.dismiss();
    const toggler = document.querySelector<HTMLInputElement>('input.overlayToggler[data-overlay-key="biomeBoundaries"]');
    if (toggler) toggler.checked = false;
    showOverlay('biomeBoundaries', false);
    updateURLWithOverlays(getEnabledOverlays());
  };
  const spawnNotice = mountCreatureSpawnNotice(viewControls,
    () => AuthUI.showGetProModal(), dismissSpawnView);
  spawnSharing = createCreatureSpawnSharing({
    loadSpawn: async id => {
      if (!isProUser()) return null;
      await loadExtendedCreatures();
      return isProUser() ? getExtendedCreature(id)?.spawnLocation ?? null : null;
    },
    apply: applySpawnRegions,
    clearFocus: () => clearCreatureSpawnBiomeFocus(osdRootElement),
    writeRequest: updateURLWithCreatureSpawn,
    notice: status => spawnNotice.update(status),
  }, urlState.spawnCreatureId, !urlState.pos && !urlState.targetPoiId);
  spawnSharing.setMapReady(!isDynamicMap(app.getMap()) || poiContextReady);
  // subscribe() does not replay the initial state. Wait for startup auth so a
  // returning subscriber never briefly gets the free-view notice or a fetch.
  let spawnAuthReady = false;
  const syncSpawnAccess = () => spawnSharing?.setEntitled(isProUser());
  authService.subscribe(() => { if (spawnAuthReady) syncSpawnAccess(); });
  void authService.ready.then(() => { spawnAuthReady = true; syncSpawnAccess(); });

  setCreatureSpawnNavigation({
    resolve: (raw, mode) => {
      const result = resolveSpawnRegions(raw, mode);
      return { canNavigate: isProUser() && result.supported && !!result.bounds, missing: result.supported ? result.missing : [] };
    },
    navigate: (raw, source, mode, creatureId) => {
      const id = normalizeSpawnCreatureId(creatureId);
      if (!id || mode !== 'normal' || !isProUser()) return false;
      if (!applySpawnRegions(raw, true, source)) return false;
      spawnSharing!.setMapReady(true);
      if (spawnSharing!.rememberApplied(id)) return true;
      clearCreatureSpawnBiomeFocus(osdRootElement);
      return false;
    },
  });

  // Covers the original toggle and programmatic overlay changes too. Auth loss
  // only clears the filter, so it keeps the pending URL request for later login.
  let boundariesEnabled = osdRootElement.classList.contains('show-biomeBoundaries');
  new MutationObserver(() => {
    const enabled = osdRootElement.classList.contains('show-biomeBoundaries');
    if (boundariesEnabled && !enabled) spawnSharing?.dismiss();
    boundariesEnabled = enabled;
  }).observe(osdRootElement, { attributes: true, attributeFilter: ['class'] });

  const shareEl = assertElementById("shareButton", HTMLElement);
  shareEl.addEventListener("click", async (ev) => {
    ev.preventDefault();
    const finalUrl = getShareUrl();

    window.navigator.clipboard
      .writeText(finalUrl)
      .then(() => {
        const toastElement = assertElementById("shareToast", HTMLElement);
        const toastBody = toastElement.querySelector(".toast-body");
        if (toastBody) {
          toastBody.innerHTML = `<i class="bi bi-check-circle me-3"></i>${i18next.t("share.copied")}`;
        }
        const toast = new bootstrap.Toast(toastElement, {
          autohide: true,
          delay: 2000,
        });
        toast.show();
      })
      .catch((err) => {
        console.error("Failed to copy to clipboard:", err);
      });
  });

  // Mouse tracker for displaying coordinates
  initMouseTracker({
    osd: app.osd,
    osdElement: osdRootElement,
    tooltipElement: assertElementById("coordinate", HTMLElement),
  });

  // Handle renderer changes
  rendererForm.addEventListener("change", (ev) => {
    if (!ev.target || !(ev.target as HTMLElement).matches('input[type="radio"][name="renderer"]')) return;

    ev.stopPropagation();
    const newRenderer = (rendererForm.elements as any)["renderer"].value;

    if (isRenderer(newRenderer)) {
      setStoredRenderer(newRenderer);
      window.location.reload();
    }
  });

  // Handle spoiler-free toggle — reload page to re-render all tiles
  // (same approach as renderer toggle, OSD tile cache can't be selectively invalidated)
  const spoilerFreeToggle = document.getElementById("spoilerFreeToggle") as HTMLInputElement | null;
  const skipCreaturesToggle = document.querySelector<HTMLInputElement>("#skipCreaturesToggle");
  function syncMarkerControls(baked: boolean) {
    bakedViewActive = baked;
    // Both switches remain available on a Daily. Turning one on opens the
    // same seed with live markers because the published sprites are fixed.
    if (spoilerFreeToggle) spoilerFreeToggle.checked = isSpoilerFree();
    if (skipCreaturesToggle) skipCreaturesToggle.checked = isSkipCreatures();
    const seed = document.querySelector<HTMLInputElement>("#dynamicSeedInput");
    if (seed && !classicLocked) seed.style.webkitTextSecurity = isSpoilerFree() ? "disc" : "none";
  }
  syncMarkerControls(isBakedSeedView());
  window.addEventListener("bakedSeedChange", () => {
    syncMarkerControls(isBakedSeedView());
    loadingProgress.setBaked(bakedViewActive);
  });
  if (spoilerFreeToggle) {
    spoilerFreeToggle.addEventListener("change", () => {
      setSpoilerFree(spoilerFreeToggle.checked);
      // Dispose the popover entirely and remove any leftover DOM elements
      // before reloading, to prevent it from lingering after page restore.
      const label = document.querySelector<HTMLElement>('label[for="spoilerFreeToggle"]');
      if (label) {
        const popover = bootstrap.Popover.getInstance(label);
        if (popover) popover.dispose();
        label.blur();
      }
      spoilerFreeToggle.blur();
      document.querySelectorAll('.popover').forEach((el: Element) => el.remove());
      // Defer reload briefly so the DOM cleanup above takes effect
      setTimeout(() => window.location.reload(), 50);
    });
  }

  initStartMapToggle(document.querySelector<HTMLInputElement>('#classicFirstToggle'),
    () => updateURL({ map: app.getMap(), pos: app.osd.getZoomPos() }));

  // Handle light-mode toggle — full reload so OSD re-opens without the
  // left/right PW static tile sources. Dynamic generation is IDB-cached,
  // so the reload cost is essentially just a page refresh.
  const lightModeToggle = document.getElementById("lightModeToggle") as HTMLInputElement | null;
  if (lightModeToggle) {
    lightModeToggle.checked = isLightMode();
    lightModeToggle.addEventListener("change", () => {
      setLightMode(lightModeToggle.checked);
      lightModeToggle.blur();
      setTimeout(() => window.location.reload(), 50);
    });
  }

  if (skipCreaturesToggle) {
    skipCreaturesToggle.addEventListener("change", () => {
      setSkipCreatures(skipCreaturesToggle.checked);
      skipCreaturesToggle.blur();
      setTimeout(() => window.location.reload(), 50);
    });
  }

  // "Animated portals" toggle — drives the GPU portal renderer directly, so no
  // reload: portals/index.ts subscribes to the setting and starts/stops the
  // worker in place. Available on baked and generated maps alike.
  const portalAnimationsToggle = document.getElementById("portalAnimationsToggle") as HTMLInputElement | null;
  if (portalAnimationsToggle) {
    portalAnimationsToggle.checked = isPortalAnimations();
    portalAnimationsToggle.addEventListener("change", () => {
      setPortalAnimations(portalAnimationsToggle.checked);
      portalAnimationsToggle.blur();
    });
  }

  initKonamiCode();
  if (isDynamicMap(app.getMap())) {
    void runDynamicMapFromURL(dynamicOpts, false, initialDaily).catch(reportMapStartupFailure);
  }
  finishNavbarStartup();
  if (!isDynamicMap(app.getMap())) allowAnnouncements(true);
}
