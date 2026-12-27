/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
type Values = Record<string, unknown>;
type Settings = Values & { date: ReturnType<typeof getDateAndTime> | null };

export function getDateAndTime() {
  const date = new Date();
  return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(),
    hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds() };
}

export function defaultRenderLayers() {
  return { biomeBackground: true, customArt: false, atmosphere: false, tileOverlays: true,
    pixelScenes: true, secrets: true, misc: true, pois: true };
}

// Messages can carry future options. Keep own fields while disallowing a
// saved JSON key from changing either settings object's prototype.
function merge(target: Values, input: Values) {
  for (const key of Object.keys(input)) {
    if (key !== '__proto__' && key !== 'constructor' && key !== 'prototype') target[key] = input[key];
  }
}

export function createGenerationSettings(full: boolean) {
  const appSettings: Settings = {
    enableStaticPixelScenes: full ? 'all' : 'some', skipCosmeticScenes: true, ...(full && { customArt: false }),
    enableEdgeNoise: true, blockEdgeSpawns: false, fixHolyMountainEdgeNoise: true, rngInfo: false, recolorMaterials: true,
    ...(full && { materialTextures: true, engineTerrain: true, edgeDecals: true }),
    clearSpawnPixels: false, visitedCoalmineAltShrine: false, excludeTaikasauva: false, excludeEdgeCases: false,
    biomeOverlayMode: full ? 'normal' : 'cheap', showEnemies: false, enableHamisHints: false, gameMode: 'normal',
    noMoreShuffle: false, greedCurse: false, extraItemsInHolyMountain: 0, accessibilityMode: false, simplePoiSymbols: false,
    poiScale: 1, scalePoisWithZoom: false, highlightPoiScale: 1, scaleHighlightedPoisWithZoom: true,
    date: null, spellFlags: [], sunGem: false, darksunGem: false, sunState: false, darksunState: false,
    ...(full && { renderLayers: defaultRenderLayers(), terrainRenderer: 'gl', debugLayerTimings: false,
      renderEverything: false, checkerboardUnpainted: true, biomeBoundaryContour: false, pixelSceneBitmapBudgetMB: 512 }),
  };

  function updateSettings(input: Values, scanDate?: ReturnType<typeof getDateAndTime>) {
    if (!input || typeof input !== 'object') return;
    const flags = Object.hasOwn(input, 'spellFlags') ? input.spellFlags : null;
    const spells = flags ?? appSettings.spellFlags ?? [];
    const layers: Values = full ? { ...(appSettings.renderLayers as Values) } : {};
    if (full && Object.hasOwn(input, 'renderLayers') && input.renderLayers && typeof input.renderLayers === 'object') {
      merge(layers, input.renderLayers as Values);
    }
    merge(appSettings, input);
    // One scan can cross midnight while waiting for the layout. Its workers
    // and regular starting loadout must use the same local day as its owner.
    appSettings.date = scanDate ?? getDateAndTime();
    if (scanDate) appSettings.scanDate = scanDate;
    else delete appSettings.scanDate;
    appSettings.spellFlags = spells;
    if (!full) return;
    appSettings.renderLayers = layers;
    if (appSettings.terrainRenderer === 'gl') {
      appSettings.enableStaticPixelScenes = 'all';
      appSettings.skipCosmeticScenes = false;
      appSettings.customArt = false;
      layers.customArt = layers.atmosphere = false;
    }
  }

  return { appSettings, updateSettings };
}
