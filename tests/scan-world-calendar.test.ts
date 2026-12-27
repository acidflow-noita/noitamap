import { expect, it, vi } from 'vitest';
import { scanWorldSpawns } from '../src/telescope/scan-world-spawns';
import { createGenerationSettings, getDateAndTime } from '../src/worldgen/generation-settings';

it.each([true, false])('keeps the local scan date when the renderer starts after midnight (full=%s)', async full => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 26, 23, 59, 59));
    const calendar = getDateAndTime();
    const { updateSettings, appSettings } = createGenerationSettings(full);
    updateSettings({}, calendar);
    vi.setSystemTime(new Date(2026, 11, 27));
    const startRenderer = () => updateSettings({ clearSpawnPixels: true });
    startRenderer();
    const checks: unknown[] = [];
    const observe = () => checks.push([appSettings.date, appSettings.scanDate, appSettings.clearSpawnPixels]);
    await scanWorldSpawns({
      calendar, biomeData: { pixels: new Uint32Array(70 * 48) }, tileSpawns: [], seed: 195331, ngPlus: 0, pw: 0,
      gameMode: 'normal', perks: {}, skipCosmeticScenes: false, dailySeed: false, elevatorColumns: [],
    }, {
      updateSettings,
      scanSpawnFunctions() { observe(); return { generatedSpawns: [], finalPixelScenes: [] }; },
      getSpecialPoIs() { observe(); return []; },
      addStaticPixelScenes() { observe(); },
    }, async () => startRenderer());
    expect(checks).toEqual(Array(9).fill([calendar, calendar, true]));
    expect(getDateAndTime().day).toBe(27);
  } finally { vi.useRealTimers(); }
});
