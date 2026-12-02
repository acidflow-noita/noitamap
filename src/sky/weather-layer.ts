import { localWeatherOptions } from './weather-options';
import { readCameraMatrix, portalZoomActive } from '../portals/geometry';
import type { MatteRect } from './matte';
import type { RainSettings } from './start-state';
import type { RainTerrain } from './weather-particles';
import type { WeatherReply, WeatherRequest } from './weather-runtime';

declare const OpenSeadragon: any;

export function weatherView(x: number, y: number, width: number, height: number): MatteRect | null {
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
      y >= 512 || y + height <= -31744) return null;
  const step = 2 ** Math.max(0, Math.ceil(Math.log2(Math.max(width / 960, height / 640, Math.sqrt(width * height / 220000)))));
  const left = Math.floor(x / step) * step, top = Math.floor(y / step) * step;
  return { x: left, y: top, width: Math.ceil((x + width - left) / step),
    height: Math.ceil((y + height - top) / step), step };
}

export function attachWeather(viewer: any, worker: Worker, seed: number, settings: RainSettings,
  terrain: RainTerrain, selected: number) {
  const options = localWeatherOptions();
  if (options.mode === 'off' || !viewer.canvas) return;
  const canvas = document.createElement('canvas');
  canvas.setAttribute('aria-hidden', 'true');
  canvas.dataset.weatherType = settings.type;
  canvas.dataset.weatherState = 'paused';
  Object.assign(canvas.style, { position: 'absolute', left: '0', top: '0', transformOrigin: '0 0',
    pointerEvents: 'none', imageRendering: 'pixelated', display: 'none' });
  let id = 0, pending = 0, pendingTimer = 0, revision = '', initialized = false;
  let bitmapMode = false;
  let active = false, moving = false, disposed = false;
  let hiddenAt = document.hidden ? performance.now() : undefined, hiddenTime = 0;
  const activeAge = () => (hiddenAt ?? performance.now()) - selected - hiddenTime;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const post = (message: WeatherRequest, transfer: Transferable[] = []) => worker.postMessage(message, transfer);
  function pause() {
    cancelAnimationFrame(pending); clearTimeout(pendingTimer); pending = pendingTimer = 0;
    if (revision) {
      revision = '';
      post({ type: 'weather-stop', id: ++id });
    }
    canvas.style.display = 'none';
    canvas.dataset.weatherState = 'paused';
  }
  function update() {
    pending = 0;
    if (disposed || moving || document.hidden) { pause(); return; }
    const viewport = viewer.viewport, w = viewer.canvas.clientWidth, h = viewer.canvas.clientHeight;
    if (!viewport || w <= 0 || h <= 0) { pause(); return; }
    const point = (x: number, y: number) => viewport.pixelFromPoint(new OpenSeadragon.Point(x, y), true);
    const m = readCameraMatrix(point, w, viewport.getFlip?.());
    active = portalZoomActive(m, active, undefined, undefined, viewport.getZoom(true));
    const scale = Math.hypot(m.a, m.b);
    // A one-world-pixel flake must cover enough of a screen pixel to be visible.
    if (!active || scale < 0.5) { pause(); return; }
    const bounds = viewport.getBounds(true).getBoundingBox();
    const view = weatherView(bounds.x, bounds.y, bounds.width, bounds.height);
    if (!view) { pause(); return; }
    const still = motion.matches || options.mode === 'still';
    const key = [view.x, view.y, view.width, view.height, view.step, still].join('/');
    const { x, y, width, height, step } = view;
    canvas.style.transform = 'matrix(' + [m.a * step, m.b * step, m.c * step, m.d * step,
      m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f].join(',') + ')';
    if (key === revision) return;
    revision = key;
    const gameFrame = Math.floor(activeAge() * 0.06) + 300;
    if (settings.duration > 0 && gameFrame >= settings.duration) {
      if (initialized) post({ type: 'weather-stop', id: ++id });
      canvas.style.display = 'none'; canvas.dataset.weatherState = 'finished'; return;
    }
    if (!initialized) {
      try {
        let target: OffscreenCanvas | undefined;
        try { target = canvas.transferControlToOffscreen?.(); } catch { /* Present one worker bitmap instead. */ }
        bitmapMode = !target;
        post({ type: 'weather-init', canvas: target, settings, terrain, seed, metrics: !!options.metrics }, target ? [target] : []);
        // Keep DOM markers and interactive overlays above the precipitation.
        const host = viewer.canvas;
        host.insertBefore(canvas, host.querySelector(':scope > .openseadragon-overlaycontainer'));
        initialized = true;
      } catch { dispose(); return; }
    }
    canvas.style.display = 'none';
    canvas.style.width = width + 'px'; canvas.style.height = height + 'px';
    if (bitmapMode) { canvas.width = width; canvas.height = height; }
    post({ type: 'weather-view', view, id: ++id, still, gameFrame });
  }
  function schedule() {
    if (!moving && !pending && !disposed && !document.hidden) pending = requestAnimationFrame(update);
  }
  function startMove() { moving = true; pause(); }
  function endMove() { moving = false; schedule(); }
  function visibility() {
    if (document.hidden) { hiddenAt ??= performance.now(); pause(); return; }
    if (hiddenAt !== undefined) { hiddenTime += performance.now() - hiddenAt; hiddenAt = undefined; }
    schedule();
  }
  const handlers = { 'animation-start': startMove, 'animation-finish': endMove,
    'viewport-change': schedule, resize: schedule, rotate: schedule, flip: schedule };
  for (const [event, handler] of Object.entries(handlers)) viewer.addHandler(event, handler);
  document.addEventListener('visibilitychange', visibility);
  motion.addEventListener('change', schedule);
  function receive(data: WeatherReply) {
    if (disposed || data.id !== id) { data.bitmap?.close(); return; }
    if (data.bitmap) {
      try { canvas.getContext('2d')?.drawImage(data.bitmap, 0, 0); }
      finally { data.bitmap.close(); }
    }
    canvas.dataset.weatherState = data.weather;
    canvas.style.display = ['playing', 'still'].includes(data.weather) ? 'block' : 'none';
    if (data.metrics) canvas.dataset.weatherMetrics = JSON.stringify(data.metrics);
    if (data.weather === 'still' && settings.duration > 0 && !pendingTimer) {
      const remaining = (settings.duration - 300) * 1000 / 60 - activeAge();
      pendingTimer = window.setTimeout(() => { revision = ''; pendingTimer = 0; update(); }, Math.max(0, remaining) + 20);
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true; pause(); canvas.remove();
    document.removeEventListener('visibilitychange', visibility);
    motion.removeEventListener('change', schedule);
    for (const [event, handler] of Object.entries(handlers)) viewer.removeHandler(event, handler);
  }
  schedule();
  return { dispose, receive };
}
