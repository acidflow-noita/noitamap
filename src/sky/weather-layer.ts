import { localWeatherOptions, rainCameraDepth } from './weather-options';
import { readCameraMatrix, portalZoomActive, PORTAL_CORE_SIZE, PORTAL_ENTER_PIXELS, PORTAL_EXIT_PIXELS,
  PORTAL_RESUME_LOG_ZOOM, PORTAL_STOP_LOG_ZOOM, type CameraMatrix } from '../portals/geometry';
import type { MatteRect } from './matte';
import type { RainSettings } from './start-state';
import type { RainTerrain } from './weather-particles';
import { isWeatherForeground, weatherForeground } from './weather-foreground';
import type { WeatherReply, WeatherRequest } from './weather-runtime';

declare const OpenSeadragon: any;

const overviewZoom = 2 ** (-PORTAL_STOP_LOG_ZOOM / 100);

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
  const osd = viewer.viewer ?? viewer;
  function createCanvas() {
    const c = document.createElement('canvas');
    c.setAttribute('aria-hidden', 'true');
    c.dataset.weatherType = settings.type;
    c.dataset.weatherState = 'paused';
    Object.assign(c.style, { position: 'absolute', left: '0', top: '0', transformOrigin: '0 0',
      pointerEvents: 'none', imageRendering: 'pixelated', display: 'none' });
    return c;
  }
  const canvas = createCanvas();
  let bitmapContext: ImageBitmapRenderingContext | null = null, drawContext: CanvasRenderingContext2D | null = null;
  let initialized = false, disposed = false, busy = false, active = false;
  let id = 0, pending = 0, expiry = 0, requestedStill = false;
  let emitterFading = false;
  let hasDeposits = false, requestedEnded = false;
  let reading: AbortController | undefined, retry = 0, retryDelay = 1000;
  let requested: MatteRect | undefined, displayed: MatteRect | undefined, emitter: MatteRect | undefined;
  let savedView: MatteRect | undefined, savedRevision = -1;
  let foregroundRegion: MatteRect | undefined;
  let terrainRevision = 0;
  let matrix: CameraMatrix | undefined;
  let hiddenAt = document.hidden ? performance.now() : undefined, hiddenTime = 0;
  const activeAge = () => (hiddenAt ?? performance.now()) - selected - hiddenTime;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const post = (message: WeatherRequest, transfer: Transferable[] = []) => worker.postMessage(message, transfer);

  function pause(state = 'paused', keepView = false) {
    clearTimeout(expiry); expiry = 0;
    reading?.abort(); reading = undefined;
    clearTimeout(retry); retry = 0; retryDelay = 1000;
    if (requested || (!keepView && savedView)) post({ type: 'weather-stop', id: ++id, keepView });
    if (keepView && requested && !busy) { savedView = requested; savedRevision = terrainRevision; }
    if (!keepView) { savedView = undefined; displayed = undefined; }
    requested = emitter = foregroundRegion = undefined;
    busy = false;
    if (canvas.dataset.weatherState !== state) canvas.dataset.weatherState = state;
    if (canvas.style.display !== 'none') canvas.style.display = 'none';
  }

  function project(c: HTMLCanvasElement, rect: MatteRect, m: CameraMatrix) {
    c.style.transform = 'matrix(' + [m.a, m.b, m.c, m.d,
      m.a * rect.x + m.c * rect.y + m.e, m.b * rect.x + m.d * rect.y + m.f].join(',') + ')';
  }

  function initialize() {
    bitmapContext = canvas.getContext('bitmaprenderer');
    if (!bitmapContext) drawContext = canvas.getContext('2d', { alpha: true });
    if (!bitmapContext && !drawContext) throw Error('Weather canvas unavailable');
    post({ type: 'weather-init', settings, terrain, seed, metrics: !!options.metrics });
    osd.canvas.insertBefore(canvas, osd.overlaysContainer);
    initialized = true;
  }

  function update() {
    if (disposed) return;
    if (document.hidden) { pause(); return; }
    const viewport = viewer.viewport;
    if (!viewport) { pause(); return; }
    const zoom = viewport.getZoom(true);
    // Weather is always paused at this zoom, regardless of rotation or flip.
    // Overview pans can skip layout reads and all three projected points.
    if (zoom > 0 && zoom <= overviewZoom) {
      if (active || requested || canvas.dataset.weatherState !== 'paused') {
        active = false;
        pause('paused', true);
      }
      return;
    }
    const w = viewer.canvas.clientWidth, h = viewer.canvas.clientHeight;
    if (w <= 0 || h <= 0) { pause(); return; }
    const point = (x: number, y: number) => viewport.pixelFromPoint(new OpenSeadragon.Point(x, y), true);
    matrix = readCameraMatrix(point, w, viewport.getFlip?.());
    active = portalZoomActive(matrix, active, undefined, undefined, zoom);
    if (!active) { pause('paused', true); return; }
    // Fade across the last visible notch. Both sides of the pause/resume
    // threshold are transparent, so returning from the overview cannot flash.
    const pixels = PORTAL_CORE_SIZE * Math.hypot(matrix.a, matrix.b);
    const opacity = Math.max(0, Math.min(1,
      (pixels - PORTAL_ENTER_PIXELS) / (PORTAL_ENTER_PIXELS - PORTAL_EXIT_PIXELS),
      (PORTAL_RESUME_LOG_ZOOM + 100 * Math.log2(zoom)) / (PORTAL_STOP_LOG_ZOOM - PORTAL_RESUME_LOG_ZOOM)));
    if (opacity === 0) { pause('paused', true); return; }
    const alpha = String(Math.round(opacity * 1000) / 1000);
    const fading = opacity < 1;
    if (canvas.style.opacity !== alpha) canvas.style.opacity = alpha;
    const bounds = viewport.getBounds(true).getBoundingBox();
    const camera = weatherView(bounds.x, bounds.y, bounds.width, bounds.height);
    if (!camera) { pause(); return; }
    if (displayed) {
      project(canvas, displayed, matrix);
      if (canvas.style.display === 'none') canvas.style.display = 'block';
    }
    const gameFrame = Math.floor(activeAge() * 0.06) + 300;
    const ended = settings.duration > 0 && gameFrame >= settings.duration;
    if (ended && !hasDeposits) { pause('finished'); return; }
    const still = motion.matches || options.mode === 'still';
    if (requested && coversWeatherView(requested, camera) && still === requestedStill && ended === requestedEnded) {
      if (busy || ended) return;
      if (emitter && (emitterFading !== fading || Math.abs(emitter.x - camera.x) >= 32 || Math.abs(emitter.y - camera.y) >= 32
          || Math.abs(emitter.width - camera.width) * camera.step >= 32)) {
        emitter = camera;
        emitterFading = fading;
        post({ type: 'weather-camera', camera, id, fading });
      }
      return;
    }
    if (!initialized) {
      try { initialize(); }
      catch { dispose(); return; }
    }
    requested = savedView && savedRevision === terrainRevision && coversWeatherView(savedView, camera) ?
      savedView : bufferedWeatherView(camera);
    savedView = undefined;
    foregroundRegion = undefined;
    requestedStill = still;
    requestedEnded = ended;
    emitter = camera;
    emitterFading = fading;
    busy = true;
    reading?.abort();
    clearTimeout(retry); retry = 0;
    post({ type: 'weather-view', view: requested, camera, id: ++id, still, gameFrame, terrainRevision, fading });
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
  const world = osd.world;
  function terrainChanged({ item }: { item: any }) {
    // OSD adds the item immediately before its success callback tags the source.
    queueMicrotask(() => {
      if (disposed || !isWeatherForeground(item.source)) return;
      terrainRevision++;
      if (!requested) return;
      if (foregroundRegion) {
        const b = item.getBoundsNoRotate(true), r = foregroundRegion;
        if (b.x >= r.x + r.width * r.step || b.y >= r.y + r.height * r.step ||
            b.x + b.width <= r.x || b.y + b.height <= r.y) return;
      }
      // Keep the current world projection and particles until the new terrain
      // is ready. Removing the front canvas here made weather jump on a pan.
      reading?.abort();
      requested = undefined;
      schedule();
    });
  }
  world.addHandler('add-item', terrainChanged);
  world.addHandler('remove-item', terrainChanged);
  document.addEventListener('visibilitychange', visibility);
  motion.addEventListener('change', schedule);

  function receive(data: WeatherReply) {
    if (disposed || data.id !== id || !requested) {
      data.bitmap?.close();
      if (!disposed && data.frame !== undefined) post({ type: 'weather-presented', frame: data.frame });
      return;
    }
    if (data.weather === 'foreground' && data.rect) {
      const { rect, contacts } = data;
      foregroundRegion = rect;
      reading?.abort();
      const controller = reading = new AbortController();
      void (async () => {
        const regions = contacts ?? [rect], images: (ImageBitmap | undefined)[] = [];
        try {
          // Submit small batches so a wide view cannot monopolize tile reads
          // or the generated map's terrain renderer.
          for (let i = 0; i < regions.length; i += 2) {
            controller.signal.throwIfAborted();
            const reads = await Promise.allSettled(regions.slice(i, i + 2).map(r => weatherForeground(viewer, r, controller.signal)));
            for (const read of reads) images.push(read.status === 'fulfilled' ? read.value : undefined);
            if (reads.some(read => read.status === 'rejected')) throw Error('Weather terrain unavailable');
          }
          controller.signal.throwIfAborted();
          const transfer = images.filter((b): b is ImageBitmap => !!b);
          post({ type: 'weather-foreground', id: data.id, bitmap: contacts ? undefined : images[0], contacts: contacts && images }, transfer);
        } catch {
          images.forEach(image => image?.close());
          if (!controller.signal.aborted && !disposed && id === data.id) post({ type: 'weather-foreground', id: data.id, failed: true });
        }
      })();
      return;
    }
    const firstFrame = busy;
    busy = false;
    if (data.hasDeposits !== undefined) hasDeposits = data.hasDeposits;
    if (data.weather === 'playing' || data.weather === 'still' || data.weather === 'settled') {
      if (!data.bitmap || !data.rect) return;
      const bitmap = data.bitmap;
      try {
        if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
        if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
        if (bitmapContext) bitmapContext.transferFromImageBitmap(bitmap);
        else {
          drawContext!.globalCompositeOperation = 'copy';
          drawContext!.drawImage(bitmap, 0, 0);
        }
        const rect = data.rect;
        if (!displayed || displayed.x !== rect.x || displayed.y !== rect.y || displayed.step !== rect.step
            || displayed.width !== rect.width || displayed.height !== rect.height) {
          // A pool can spill below the old roof, or detail can refine the
          // surface, while this same view is playing. Present its dimensions
          // in the same turn as the bitmap that owns them.
          displayed = rect;
          canvas.style.width = displayed.width * displayed.step + 'px';
          canvas.style.height = displayed.height * displayed.step + 'px';
          if (matrix) project(canvas, displayed, matrix);
          canvas.style.display = 'block';
        }
      } finally {
        bitmap.close();
        if (data.frame !== undefined) post({ type: 'weather-presented', frame: data.frame });
      }
    } else if (data.weather !== 'unavailable' || !displayed) {
      displayed = undefined;
      canvas.style.display = 'none';
    }
    if (canvas.dataset.weatherState !== data.weather) canvas.dataset.weatherState = data.weather;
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
