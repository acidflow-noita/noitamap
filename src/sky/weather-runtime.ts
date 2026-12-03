import type { MatteRect, SkyMatte } from './matte';
import { addForegroundRoof, RainParticles, rainRoof, weatherMaskRect, type RainTerrain, type Roof } from './weather-particles';
import { precipitationWind, type RainSettings } from './start-state';

export type WeatherRequest =
  | { type: 'weather-init'; canvas?: OffscreenCanvas; backCanvas?: OffscreenCanvas; settings: RainSettings; terrain: RainTerrain; seed: number; metrics: boolean }
  | { type: 'weather-view'; view: MatteRect; camera?: MatteRect; id: number; still: boolean; gameFrame: number }
  | { type: 'weather-camera'; camera: MatteRect; id: number }
  | { type: 'weather-foreground'; id: number; bitmap?: ImageBitmap; failed?: boolean }
  | { type: 'weather-stop'; id: number };
export type WeatherReply = {
  weather: 'playing' | 'still' | 'sheltered' | 'finished' | 'unavailable' | 'foreground';
  id: number;
  rect?: MatteRect;
  bitmap?: ImageBitmap;
  slot?: number;
  metrics?: { particles: number; frames: number; masks: number; wind: number; p95: number; max: number };
};

export function weatherRuntime(init: Extract<WeatherRequest, { type: 'weather-init' }>,
  matte: Promise<SkyMatte>, report: (value: WeatherReply) => void) {
  const { settings, terrain } = init;
  const canvases = [init.canvas ?? new OffscreenCanvas(1, 1)];
  if (init.backCanvas) canvases.push(init.backCanvas);
  const contexts = canvases.map(c => c.getContext('2d', { alpha: true }));
  const wind = precipitationWind(init.seed);
  let current = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let active: Extract<WeatherRequest, { type: 'weather-view' }> | undefined;
  let waiting: { job: NonNullable<typeof active>; rect: MatteRect; roof: Roof } | undefined;
  let maskCanvas: OffscreenCanvas | undefined;
  let particles: RainParticles | undefined;
  let slot = 0, frame = 0, frames = 0, masks = 0, expensive = 0;
  let clockStart = 0, startFrame = 0, lastPaint = 0;
  let published: WeatherReply['weather'] | undefined;
  const samples: number[] | undefined = init.metrics ? [] : undefined;
  let alternate: Promise<(x: number, y: number) => number | undefined> | undefined;
  const replacements = new Set(terrain.surfaceCells);

  function replacementGround(rect: MatteRect) {
    const cells = terrain.surfaceCells;
    if (!cells?.length) return;
    // Most NG+ views contain only captured scenery. Load the procedural
    // material field only when some of this camera's columns actually use it.
    let intersects = false;
    const xEnd = Math.ceil((rect.x + rect.width * rect.step) / 512);
    const yEnd = Math.ceil((rect.y + rect.height * rect.step) / 512);
    for (let cy = Math.floor(Math.max(-2048, rect.y) / 512); cy < yEnd && !intersects; cy++) {
      for (let cx = Math.floor(rect.x / 512); cx < xEnd && !intersects; cx++) {
        const col = ((cx + terrain.width / 2) % terrain.width + terrain.width) % terrain.width;
        intersects = replacements.has((cy + 14) * terrain.width + col);
      }
    }
    if (!intersects) return;
    return alternate ??= import('../telescope/ng-plus-surface-field').then(({ ngPlusSurfaceField }) => {
      const landmarks = terrain.landmarks ?? [];
      const field = ngPlusSurfaceField(init.seed, terrain.pixels, cells, landmarks);
      return (x: number, y: number) => {
        if (!field.owns(x, y)) return;
        for (const mask of landmarks) {
          const dx = x - mask.x, dy = y - mask.y;
          if (dx < 0 || dy < 0 || dx >= mask.width || dy >= mask.height) continue;
          const bit = dy * mask.width + dx;
          if (mask.bits[bit >> 3] & (1 << (bit & 7))) return; // the capture owns this pixel
        }
        const id = field.surfaceMaterialAt(x, y);
        return id < 0 ? undefined : id;
      };
    });
  }
  function stop(id: number) {
    current = id;
    active = undefined;
    waiting = undefined;
    particles = undefined;
    clearTimeout(timer);
    timer = undefined;
  }

  function publish(state: WeatherReply['weather']) {
    if (!active || !particles || (state === published && !(samples && samples.length >= 30))) return;
    published = state;
    let metrics: WeatherReply['metrics'];
    if (samples) {
      samples.sort((a, b) => a - b);
      metrics = { particles: particles.count, frames, masks, wind: wind(frame),
        p95: samples[Math.floor(samples.length * .95)] ?? 0, max: samples.at(-1) ?? 0 };
      samples.length = 0;
    }
    const bitmap = !init.canvas && state === 'still' ? canvases[slot].transferToImageBitmap() : undefined;
    report({ weather: state, id: active.id, slot, metrics, bitmap });
  }

  function paint() {
    if (!active || !particles) return;
    const now = performance.now();
    const target = startFrame + Math.floor((now - clockStart) * 0.06);
    // Discard a backlog if this worker was busy with terrain tiles.
    frame = Math.max(frame, target - 3);
    for (; frame < target; frame++) particles.tick(wind(frame), settings.duration < 0 || frame < settings.duration);
    if (settings.duration > 0 && frame >= settings.duration && !particles.count) {
      publish('finished');
      return;
    }
    particles.draw(contexts[slot]!);
    frames++;
    const cost = performance.now() - now;
    samples?.push(cost);
    expensive = cost > 2 ? expensive + 1 : Math.max(0, expensive - 1);
    if (active.still || !init.canvas || expensive >= 5) { publish('still'); return; }
    publish('playing');
    lastPaint = Math.max(lastPaint + 1000 / (expensive >= 2 ? 15 : 30), now);
    timer = setTimeout(paint, Math.max(0, lastPaint - performance.now()));
  }

  async function setView(job: Extract<WeatherRequest, { type: 'weather-view' }>) {
    const { view, id } = job;
    current = id;
    waiting = undefined;
    if (!contexts[0]) { stop(id); report({ weather: 'unavailable', id }); return; }
    if (settings.duration > 0 && job.gameFrame >= settings.duration) { stop(id); report({ weather: 'finished', id }); return; }
    const rect = weatherMaskRect(view);
    masks++;
    const alpha = await (await matte).raster(rect);
    if (id !== current) return;
    const surface = await replacementGround(rect);
    if (id !== current) return;
    const roof = rainRoof(view, rect, alpha, terrain, surface);
    if (!roof) { stop(id); report({ weather: 'sheltered', id }); return; }
    // Only fetch foreground that can still receive precipitation. Authored
    // ground often cuts off most of the lower half of this rectangle.
    let floor = rect.y;
    for (const height of roof.heights) floor = Math.max(floor, height);
    const crop = { ...rect, height: Math.ceil((floor - rect.y) / rect.step) };
    waiting = { job, rect: crop, roof };
    report({ weather: 'foreground', id, rect: crop });
  }
  function setForeground(reply: Extract<WeatherRequest, { type: 'weather-foreground' }>) {
    const { id, bitmap } = reply;
    if (current !== id || !waiting) { bitmap?.close(); return; }
    const { job, rect, roof } = waiting;
    const { view } = job;
    waiting = undefined;
    try {
      if (reply.failed) { stop(id); report({ weather: 'unavailable', id }); return; }
      if (bitmap) {
        maskCanvas ??= new OffscreenCanvas(1, 1);
        if (maskCanvas.width !== rect.width) maskCanvas.width = rect.width;
        if (maskCanvas.height !== rect.height) maskCanvas.height = rect.height;
        const ctx = maskCanvas.getContext('2d', { willReadFrequently: true })!;
        ctx.globalCompositeOperation = 'copy';
        ctx.drawImage(bitmap, 0, 0);
        if (!addForegroundRoof(roof, view, rect, ctx.getImageData(0, 0, rect.width, rect.height).data)) {
          stop(id); report({ weather: 'sheltered', id }); return;
        }
      }
    } catch {
      stop(id); report({ weather: 'unavailable', id }); return;
    } finally { bitmap?.close(); }
    clearTimeout(timer);
    if (!active) {
      frame = startFrame = job.gameFrame;
      lastPaint = clockStart = performance.now();
      expensive = 0;
    }
    const camera = job.camera ?? view;
    if (particles) particles.move(view, roof, wind(frame), camera);
    else {
      particles = new RainParticles(settings, view, roof, init.seed, camera);
      particles.warm(wind(frame));
    }
    // Keep painting the front canvas until the new roof and back buffer are
    // ready. A pan changes the projection, never the particles' world positions.
    slot = (slot + 1) % canvases.length;
    const canvas = canvases[slot], ctx = contexts[slot]!;
    const w = view.width * view.step, h = view.height * view.step;
    const stride = Math.max(1, w / 2048, h / 2048, Math.sqrt(w * h / 1048576));
    const width = Math.ceil(w / stride), height = Math.ceil(h / stride);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0);
    active = job;
    published = undefined;
    paint();
  }
  function setCamera(id: number, camera: MatteRect) {
    if (active?.id === id && particles) particles.camera = camera;
  }
  return { stop, setView, setCamera, setForeground };
}
