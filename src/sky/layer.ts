import { getTileData } from "../data_sources/tile_data";
import { isLightMode } from "../light-mode";
import type { SkySetup } from "./sky-worker";
import { attachSkyImage } from "./overview-layer";
import { skyOverviewRect } from './overview';
import { startSkyFiles } from './opening-art';
import type { attachWeather } from './weather-layer';
import { localWeatherOptions } from './weather-options';
import type { GenerationResult } from '../telescope/telescope-adapter';
import { startingPrecipitation, type RainSettings } from './start-state';

import { skyCaptureMaps, type SkyMode } from './modes';

interface Session {
  mode: SkyMode;
  setup?: SkySetup;
  key?: string;
  start(setup: SkySetup, overviewUrl?: string): void;
  terrain(generation: GenerationResult): void;
  dispose(): void;
}
const active = new WeakMap<object, Session>();
const hourMs = 3600000;

function weatherType(setup: SkySetup, stamp: number) {
  return startingPrecipitation(setup.seed, setup.ngPlus, new Date(stamp))?.type ?? 'clear';
}
// Current bakes carry an absolute clock. Earlier CI containers recorded their
// calendar in UTC. A bake without either field can still supply an ISO manifest time.
type BakeClock = {
  skyStartedAt?: number;
  calendar?: { year?: number; month: number; day: number; hour?: number };
};
export function skyStartTime(
  bake: BakeClock | null,
  manifest: string | undefined,
  selectedAt: number,
): number {
  if (
    bake?.skyStartedAt !== undefined &&
    Number.isFinite(new Date(bake.skyStartedAt).getTime())
  )
    return bake.skyStartedAt;
  const c = bake?.calendar;
  if (c && c.year !== undefined && c.hour !== undefined) {
    const utc = new Date(Date.UTC(c.year, c.month - 1, c.day, c.hour));
    if (
      utc.getUTCFullYear() === c.year &&
      utc.getUTCMonth() + 1 === c.month &&
      utc.getUTCDate() === c.day &&
      utc.getUTCHours() === c.hour
    )
      return utc.getTime();
  }
  const stamp =
    manifest && /^\d{4}-\d\d-\d\dT/.test(manifest) ? Date.parse(manifest) : NaN;
  return Number.isFinite(stamp) ? stamp : selectedAt;
}

export function clearSeededSky(viewer: object) {
  active.get(viewer)?.dispose();
}

type Capture = { x: number; width: number };

export function selectedSky(viewer: object) { return active.get(viewer)?.setup; }

export function setWeatherTerrain(viewer: object, generation: GenerationResult | null) {
  if (generation) active.get(viewer)?.terrain(generation);
}

export function primeSeededSky(viewer: any, mode: SkyMode = 'regular', detail = false): Session | undefined {
  const current = active.get(viewer);
  return current?.mode === mode ? current : createSkySession(viewer, mode, detail, current);
}

function createSkySession(viewer: any, mode: SkyMode, detail: boolean, previous?: Session): Session | undefined {
  if (!viewer?.world || typeof Worker !== "function" || typeof OffscreenCanvas !== "function" ||
      typeof DecompressionStream !== "function") return;
  const captures = new Map<string, Capture>();
  for (const entry of getTileData(skyCaptureMaps[mode], isLightMode())) {
    const d = JSON.parse(entry.dziContent).Image;
    captures.set(entry.url.replace(/\.dzi$/, "_files/"), {
      x: +d.TopLeft.X,
      width: +d.Size.Width,
    });
  }
  let worker: Worker;
  let stopFiles: ReturnType<typeof startSkyFiles>;
  try {
    worker = new Worker(new URL("./sky-worker.ts", import.meta.url), { type: "module" });
    stopFiles = startSkyFiles(worker, mode, detail);
  } catch (error) {
    console.warn("[Sky] Worker unavailable", error);
    return;
  }
  previous?.dispose();
  let background: (() => void) | undefined;
  let displayed: { selection: number; remove: () => void } | undefined;
  let pending: (() => void) | undefined;
  let disposed = false, overviewReady = false, selection = 0, sequence = 0;
  type PaintJob = { selection: number; resolve(image: ImageBitmap | null): void; reject(reason: Error): void };
  const paints = new Map<number, PaintJob>();
  let weather: ReturnType<typeof attachWeather>, rain: RainSettings | null = null;
  let terrain: { seed: number; width: number; pixels: Uint32Array; surfaceCells?: Uint16Array } | undefined;
  let attaching = false;
  let selected = performance.now();
  let hiddenSince: number | undefined;
  let weatherTimer: ReturnType<typeof setTimeout> | undefined;
  const hasClock = typeof document !== 'undefined' && typeof window !== 'undefined';
  function scheduleWeather() {
    clearTimeout(weatherTimer);
    if (!hasClock || document.hidden || disposed || localWeatherOptions().stamp !== undefined) return;
    weatherTimer = setTimeout(refreshWeather, hourMs - Date.now() % hourMs);
  }
  function refreshWeather() {
    if (disposed || !session.setup) return;
    if (document.hidden) {
      hiddenSince ??= performance.now();
      clearTimeout(weatherTimer);
      return;
    }
    if (hiddenSince !== undefined) {
      selected += performance.now() - hiddenSince;
      hiddenSince = undefined;
    }
    if (localWeatherOptions().stamp !== undefined) return;
    const now = Date.now(), setup = session.setup;
    const previousTime = setup.weatherAt ?? setup.startedAt;
    if (Math.floor(previousTime / hourMs) !== Math.floor(now / hourMs)
        && weatherType(setup, previousTime) !== weatherType(setup, now)) {
      // Noita updates fog and precipitation on the hour. A new selection
      // rejects stale particle frames, but retains this run's camera and terrain.
      session.start(setup);
    } else scheduleWeather();
  }
  async function startWeather() {
    if (!rain || !overviewReady || !terrain || attaching || weather || disposed || !session.setup ||
        localWeatherOptions().mode === 'off') return;
    const current = selection;
    attaching = true;
    try {
      const { surfaceCells: cells, seed } = terrain;
      // Leave the first draw and map input ahead of optional precipitation.
      await new Promise<void>(resolve => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 750 });
        else requestAnimationFrame(() => resolve());
      });
      if (disposed || current !== selection) return;
      const [{ attachWeather }, landmarks] = await Promise.all([
        import('./weather-layer'),
        cells?.length ? import('../telescope/ng-plus-surface-landmarks').then(m => m.loadNGPlusSurfaceLandmarkMasks()) : undefined,
      ]);
      if (disposed || current !== selection) return;
      // A deferred attachment can finish in a hidden tab. The particle layer
      // starts its own pause clock now, so account for the earlier pause here.
      const start = hiddenSince === undefined ? selected : selected + (performance.now() - hiddenSince);
      weather = attachWeather(viewer, worker, seed, rain, { ...terrain, landmarks, capture: mode }, start);
    } catch (error) { console.warn('[Weather] Cannot start precipitation', error); }
    finally { if (current === selection) attaching = false; }
  }
  function retire(id: number) {
    worker.postMessage({ type: 'release', selection: id });
    for (const [key, job] of paints) if (job.selection === id) {
      job.reject(new DOMException('Sky replaced', 'AbortError'));
      paints.delete(key);
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearTimeout(weatherTimer);
    if (hasClock) {
      document.removeEventListener('visibilitychange', refreshWeather);
      window.removeEventListener('pageshow', refreshWeather);
    }
    active.delete(viewer);
    for (const job of paints.values()) job.reject(new DOMException('Sky removed', 'AbortError'));
    paints.clear();
    pending?.(); displayed?.remove(); background?.();
    weather?.dispose();
    stopFiles?.();
    worker.terminate();
    viewer.removeHandler('map-change-start', dispose);
    viewer.removeHandler('before-destroy', dispose);
  }
  worker.onerror = (event) => { console.warn('[Sky] Worker unavailable', event.message); dispose(); };
  worker.onmessageerror = () => { console.warn('[Sky] Unreadable worker response'); dispose(); };
  worker.onmessage = ({ data }) => {
    if (!disposed && data.id !== undefined && !data.weather) {
      const job = paints.get(data.id);
      if (!job || job.selection !== data.selection) { data.bitmap?.close(); return; }
      paints.delete(data.id);
      if (data.error) job.reject(new Error(data.error));
      else job.resolve(data.bitmap ?? null);
      return;
    }
    if (disposed || (data.selection !== undefined && data.selection !== selection)) {
      data.overview?.close(); data.background?.close(); data.bitmap?.close();
      return;
    }
    if (data.weather) { if (weather) weather.receive(data); else data.bitmap?.close(); return; }
    if (data.background) {
      background?.();
      background = attachSkyImage(viewer, data.background, captures);
    } else if (data.overview) {
      const current = selection, fallback = data.fallback;
      pending = attachSkyImage(viewer, data.overview, captures, rect => {
        if (disposed || (current !== selection && current !== displayed?.selection))
          return Promise.reject(new DOMException('Sky replaced', 'AbortError'));
        return new Promise<ImageBitmap | null>((resolve, reject) => {
          const id = ++sequence;
          paints.set(id, { selection: current, resolve, reject });
          worker.postMessage({ type: 'paint', id, rect, selection: current });
        });
      }, () => {
        if (disposed || current !== selection) return;
        if (displayed) { displayed.remove(); retire(displayed.selection); }
        displayed = { selection: current, remove: pending! };
        pending = undefined;
        overviewReady = true;
        if (mode === 'ng-plus') (viewer.viewer ?? viewer).raiseEvent?.('seeded-sky-presented');
        void startWeather();
      }, () => !disposed && !fallback && current === selection && current === displayed?.selection &&
        overviewReady && !pending && Math.floor((session.setup?.weatherAt ?? 0) / hourMs) === Math.floor(Date.now() / hourMs));
    } else if (data.ready) {
      rain = data.rain;
      void startWeather();
    } else if (data.error) {
      session.key = undefined;
      console.warn('[Sky] Cannot prepare panorama', data.error);
    }
  };
  const session: Session = {
    mode,
    dispose,
    terrain(generation) {
      if (generation.seed !== session.setup?.seed || generation.ngPlus !== session.setup.ngPlus) return;
      terrain = { seed: generation.seed, width: generation.worldSize, pixels: generation.biomeData.pixels,
        surfaceCells: generation.biomeData.ngPlusSurfaceCells };
      void startWeather();
    },
    start(setup, overviewUrl) {
      // A zoom can expose new tiles of the displayed sky until the incoming
      // one is ready. Retire only superseded preparations at this point.
      if (selection && selection !== displayed?.selection) retire(selection);
      selection++;
      const sameRun = session.setup?.seed === setup.seed && session.setup.ngPlus === setup.ngPlus;
      if (!sameRun) {
        selected = performance.now();
        hiddenSince = hasClock && document.hidden ? selected : undefined;
        terrain = undefined;
      }
      pending?.(); pending = undefined;
      weather?.dispose(); weather = undefined;
      rain = null; attaching = false; overviewReady = false;
      const weatherAt = localWeatherOptions().stamp ?? Date.now();
      // A static panorama is a valid fallback only for matching weather.
      if (overviewUrl && weatherType(setup, setup.startedAt) !== weatherType(setup, weatherAt)) overviewUrl = undefined;
      session.setup = { ...setup, weatherAt };
      // An unpositioned Daily has no URL zoom at prime time. The viewer has
      // now fitted the map, so start the detailed mask with the panorama.
      const osd = viewer.viewer ?? viewer;
      const detail = overviewUrl && (osd.viewport?.getZoom?.(true) ?? 0) *
        (osd.drawer?.canvas?.width ?? 0) * skyOverviewRect.step > 1;
      worker.postMessage({ type: 'start', setup: session.setup, selection, ...(overviewUrl && { overviewUrl }),
        ...(detail && { detail: true }) });
      scheduleWeather();
    },
  };
  active.set(viewer, session);
  if (hasClock) {
    document.addEventListener('visibilitychange', refreshWeather);
    window.addEventListener('pageshow', refreshWeather);
  }
  viewer.addHandler("map-change-start", dispose);
  viewer.addHandler("before-destroy", dispose);
  return session;
}

export function showSeededSky(viewer: any, seed: number, ngPlus: number, startedAt: number, overviewUrl?: string, mode: SkyMode = ngPlus ? "ng-plus" : "regular") {
  const clock = localWeatherOptions().stamp;
  if (clock !== undefined && Math.floor(clock / 3600000) !== Math.floor(startedAt / 3600000)) {
    startedAt = clock; overviewUrl = undefined;
  }
  const key = JSON.stringify([mode, seed, ngPlus, Math.floor(startedAt / 3600000)]);
  const previous = active.get(viewer);
  if (previous?.key === key) return;
  const session = primeSeededSky(viewer, mode);
  if (session) {
    session.key = key;
    session.start({ seed, ngPlus, startedAt }, overviewUrl);
  }
}
