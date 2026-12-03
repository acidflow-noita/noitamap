import { localWeatherOptions, rainCameraDepth } from './weather-options';
import { readCameraMatrix, portalZoomActive, type CameraMatrix } from '../portals/geometry';
import type { MatteRect } from './matte';
import type { RainSettings } from './start-state';
import type { RainTerrain } from './weather-particles';
import { isWeatherForeground, weatherForeground } from './weather-foreground';
import type { WeatherReply, WeatherRequest } from './weather-runtime';

declare const OpenSeadragon: any;

export function weatherView(x: number, y: number, width: number, height: number): MatteRect | null {
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0 ||
      y >= rainCameraDepth || y + height <= -31744) return null;
  const step = 2 ** Math.max(0, Math.ceil(Math.log2(Math.max(width / 960, height / 640, Math.sqrt(width * height / 220000)))));
  const left = Math.floor(x / step) * step, top = Math.floor(y / step) * step;
  return { x: left, y: top, width: Math.ceil((x + width - left) / step),
    height: Math.ceil((y + height - top) / step), step };
}

// Overscan covers a drag while the worker reads the next roof. The visible
// camera is tracked separately so the native emitter remains above the view.
export function bufferedWeatherView(camera: MatteRect): MatteRect {
  const w = camera.width * camera.step, h = camera.height * camera.step;
  const grid = Math.max(32, camera.step);
  const left = Math.floor((camera.x - w / 6) / grid) * grid;
  const top = Math.floor((camera.y - h / 6) / grid) * grid;
  return { x: left, y: top, step: camera.step,
    width: Math.ceil((camera.x + w * 7 / 6 - left) / grid) * grid / camera.step,
    height: Math.ceil((camera.y + h * 7 / 6 - top) / grid) * grid / camera.step };
}

export function coversWeatherView(buffer: MatteRect, next: MatteRect) {
  return buffer.step === next.step && buffer.x <= next.x && buffer.y <= next.y
    && buffer.x + buffer.width * buffer.step >= next.x + next.width * next.step
    && buffer.y + buffer.height * buffer.step >= next.y + next.height * next.step
    && buffer.width <= next.width * 2 + 64 && buffer.height <= next.height * 2 + 64;
}

export function attachWeather(viewer: any, worker: Worker, seed: number, settings: RainSettings,
  terrain: RainTerrain, selected: number) {
  const options = localWeatherOptions();
  if (options.mode === 'off' || !viewer.canvas) return;
  function createCanvas() {
    const c = document.createElement('canvas');
    c.setAttribute('aria-hidden', 'true');
    c.dataset.weatherType = settings.type;
    c.dataset.weatherState = 'paused';
    Object.assign(c.style, { position: 'absolute', left: '0', top: '0', transformOrigin: '0 0',
      pointerEvents: 'none', imageRendering: 'pixelated', display: 'none' });
    return c;
  }
  const front = createCanvas(), back = createCanvas();
  const canvases = [front, back];
  let canvas = front, initialized = false, disposed = false, busy = false, active = false;
  let id = 0, pending = 0, expiry = 0, requestedStill = false;
  let reading: AbortController | undefined, retry = 0, retryDelay = 1000;
  let requested: MatteRect | undefined, displayed: MatteRect | undefined, emitter: MatteRect | undefined;
  let foregroundRegion: MatteRect | undefined;
  let matrix: CameraMatrix | undefined;
  let hiddenAt = document.hidden ? performance.now() : undefined, hiddenTime = 0;
  const activeAge = () => (hiddenAt ?? performance.now()) - selected - hiddenTime;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const post = (message: WeatherRequest, transfer: Transferable[] = []) => worker.postMessage(message, transfer);

  function pause(state = 'paused') {
    clearTimeout(expiry); expiry = 0;
    reading?.abort(); reading = undefined;
    clearTimeout(retry); retry = 0; retryDelay = 1000;
    if (requested) post({ type: 'weather-stop', id: ++id });
    requested = displayed = emitter = foregroundRegion = undefined;
    busy = false;
    if (canvas.dataset.weatherState !== state) canvas.dataset.weatherState = state;
    if (canvas.style.display !== 'none') canvas.style.display = 'none';
  }

  function project(c: HTMLCanvasElement, rect: MatteRect, m: CameraMatrix) {
    c.style.transform = 'matrix(' + [m.a, m.b, m.c, m.d,
      m.a * rect.x + m.c * rect.y + m.e, m.b * rect.x + m.d * rect.y + m.f].join(',') + ')';
  }

  function initialize() {
    let target: OffscreenCanvas | undefined, spare: OffscreenCanvas | undefined;
    // Two worker canvases let the compositor switch frames atomically.
    // A browser that rejects canvas transfer can still present a worker bitmap.
    try { target = front.transferControlToOffscreen?.(); } catch { /* use a bitmap */ }
    if (target) {
      try { spare = back.transferControlToOffscreen(); } catch { /* use the front canvas */ }
    }
    post({ type: 'weather-init', canvas: target, backCanvas: spare, settings, terrain, seed,
      metrics: !!options.metrics }, target ? (spare ? [target, spare] : [target]) : []);
    viewer.canvas.insertBefore(front, viewer.canvas.querySelector(':scope > .openseadragon-overlaycontainer'));
    initialized = true;
  }

  function update() {
    if (disposed) return;
    if (document.hidden) { pause(); return; }
    const viewport = viewer.viewport, w = viewer.canvas.clientWidth, h = viewer.canvas.clientHeight;
    if (!viewport || w <= 0 || h <= 0) { pause(); return; }
    const point = (x: number, y: number) => viewport.pixelFromPoint(new OpenSeadragon.Point(x, y), true);
    matrix = readCameraMatrix(point, w, viewport.getFlip?.());
    active = portalZoomActive(matrix, active, undefined, undefined, viewport.getZoom(true));
    if (!active) { pause(); return; }
    const bounds = viewport.getBounds(true).getBoundingBox();
    const camera = weatherView(bounds.x, bounds.y, bounds.width, bounds.height);
    if (!camera) { pause(); return; }
    if (displayed) project(canvas, displayed, matrix);
    const gameFrame = Math.floor(activeAge() * 0.06) + 300;
    if (settings.duration > 0 && gameFrame >= settings.duration) { pause('finished'); return; }
    const still = motion.matches || options.mode === 'still';
    if (busy && requested && coversWeatherView(requested, camera) && still === requestedStill) return;
    if (requested && coversWeatherView(requested, camera) && still === requestedStill) {
      if (emitter && (Math.abs(emitter.x - camera.x) >= 32 || Math.abs(emitter.y - camera.y) >= 32
          || Math.abs(emitter.width - camera.width) * camera.step >= 32)) {
        emitter = camera;
        post({ type: 'weather-camera', camera, id });
      }
      return;
    }
    if (!initialized) {
      try { initialize(); }
      catch { dispose(); return; }
    }
    requested = bufferedWeatherView(camera);
    foregroundRegion = undefined;
    requestedStill = still;
    emitter = camera;
    busy = true;
    reading?.abort();
    clearTimeout(retry); retry = 0;
    post({ type: 'weather-view', view: requested, camera, id: ++id, still, gameFrame });
  }
  function schedule() {
    if (!pending && !disposed && !document.hidden) pending = requestAnimationFrame(() => { pending = 0; update(); });
  }
  function visibility() {
    if (document.hidden) { hiddenAt ??= performance.now(); pause(); return; }
    if (hiddenAt !== undefined) { hiddenTime += performance.now() - hiddenAt; hiddenAt = undefined; }
    schedule();
  }
  const handlers = { 'viewport-change': update, 'after-resize': schedule, rotate: schedule, flip: schedule };
  for (const [event, handler] of Object.entries(handlers)) viewer.addHandler(event, handler);
  const world = (viewer.viewer ?? viewer).world;
  function terrainChanged({ item }: { item: any }) {
    // OSD adds the item immediately before its success callback tags the source.
    queueMicrotask(() => {
      if (disposed || !requested || !isWeatherForeground(item.source)) return;
      if (foregroundRegion) {
        const b = item.getBoundsNoRotate(true), r = foregroundRegion;
        if (b.x >= r.x + r.width * r.step || b.y >= r.y + r.height * r.step ||
            b.x + b.width <= r.x || b.y + b.height <= r.y) return;
      }
      pause();
      schedule();
    });
  }
  world.addHandler('add-item', terrainChanged);
  world.addHandler('remove-item', terrainChanged);
  document.addEventListener('visibilitychange', visibility);
  motion.addEventListener('change', schedule);

  function receive(data: WeatherReply) {
    if (disposed || data.id !== id || !requested) { data.bitmap?.close(); return; }
    if (data.weather === 'foreground' && data.rect) {
      foregroundRegion = data.rect;
      reading?.abort();
      const controller = reading = new AbortController();
      void weatherForeground(viewer, data.rect, controller.signal).then(bitmap => {
        if (controller.signal.aborted || disposed || id !== data.id) { bitmap?.close(); return; }
        post({ type: 'weather-foreground', id: data.id, bitmap }, bitmap ? [bitmap] : []);
      }).catch(() => {
        if (!controller.signal.aborted && !disposed && id === data.id)
          post({ type: 'weather-foreground', id: data.id, failed: true });
      });
      return;
    }
    const firstFrame = busy;
    busy = false;
    if (data.weather === 'playing' || data.weather === 'still') {
      const next = canvases[data.slot ?? 0];
      if (data.bitmap) {
        try {
          next.width = data.bitmap.width; next.height = data.bitmap.height;
          next.getContext('2d')?.drawImage(data.bitmap, 0, 0);
        } finally { data.bitmap.close(); }
      }
      if (firstFrame) {
        displayed = requested;
        next.style.width = displayed.width * displayed.step + 'px';
        next.style.height = displayed.height * displayed.step + 'px';
        if (matrix) project(next, displayed, matrix);
        if (next !== canvas) { canvas.replaceWith(next); canvas = next; }
        canvas.style.display = 'block';
      }
    } else {
      displayed = undefined;
      canvas.style.display = 'none';
    }
    canvas.dataset.weatherState = data.weather;
    if (data.weather === 'unavailable') {
      clearTimeout(retry);
      retry = window.setTimeout(() => { retry = 0; requested = undefined; schedule(); }, retryDelay);
      retryDelay = Math.min(30000, retryDelay * 2);
    } else retryDelay = 1000;
    if (data.metrics) canvas.dataset.weatherMetrics = JSON.stringify(data.metrics);
    if (data.weather === 'still' && settings.duration > 0 && !expiry) {
      expiry = window.setTimeout(() => { expiry = 0; update(); },
        Math.max(1, (settings.duration - 300) * 1000 / 60 - activeAge() + 1));
    }
    // The camera may have crossed the guard band while terrain was loading.
    if (firstFrame) schedule();
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(pending);
    pause(); canvas.remove();
    world.removeHandler('add-item', terrainChanged);
    world.removeHandler('remove-item', terrainChanged);
    document.removeEventListener('visibilitychange', visibility);
    motion.removeEventListener('change', schedule);
    for (const [event, handler] of Object.entries(handlers)) viewer.removeHandler(event, handler);
  }
  schedule();
  return { dispose, receive };
}
