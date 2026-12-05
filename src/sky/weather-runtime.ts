import type { MatteRect, SkyMatte } from './matte';
import { addForegroundRoof, allowsRain, RainParticles, rainRoof, weatherMaskRect, type RainTerrain, type Roof } from './weather-particles';
import { precipitationWind, type RainSettings } from './start-state';
import { WeatherDeposits } from './weather-deposits';
import { WeatherSurface } from './weather-surface';
import { weatherCaptureAir } from './weather-backdrops';

export type WeatherRequest =
  | { type: 'weather-init'; canvas?: OffscreenCanvas; settings: RainSettings; terrain: RainTerrain; seed: number; metrics: boolean }
  | { type: 'weather-view'; view: MatteRect; camera?: MatteRect; id: number; still: boolean; gameFrame: number; terrainRevision?: number; fading?: boolean }
  | { type: 'weather-camera'; camera: MatteRect; id: number; fading?: boolean }
  | { type: 'weather-presented'; frame: number }
  | { type: 'weather-foreground'; id: number; bitmap?: ImageBitmap; contacts?: (ImageBitmap | undefined)[]; failed?: boolean }
  | { type: 'weather-stop'; id: number; keepView?: boolean };
export type WeatherReply = {
  weather: 'playing' | 'still' | 'settled' | 'sheltered' | 'finished' | 'unavailable' | 'foreground';
  id: number;
  rect?: MatteRect;
  contacts?: MatteRect[];
  bitmap?: ImageBitmap;
  frame?: number;
  hasDeposits?: boolean;
  metrics?: { particles: number; impacts: number; frames: number; masks: number; wind: number; p95: number; max: number };
};

// Keep the transform of the full raster: trimming a covered area must never
// change particle density, size, or sampling phase as the camera crosses it.
export class WeatherPaintArea {
  readonly width: number;
  readonly fullHeight: number;
  readonly scaleX: number;
  readonly scaleY: number;
  private readonly airBottom: number;
  height = 0;
  rect: MatteRect;

  constructor(private readonly view: MatteRect, roof: Roof, long: boolean) {
    const w = view.width * view.step, h = view.height * view.step;
    const stride = Math.max(1, w / 2048, h / 2048, Math.sqrt(w * h / 1048576));
    this.width = Math.ceil(w / stride);
    this.fullHeight = Math.ceil(h / stride);
    this.scaleX = this.width / w;
    this.scaleY = this.fullHeight / h;
    // Include the overscan which can become visible during a drag. A single
    // open column keeps rain visible all the way to the bottom of the view.
    const first = Math.max(0, Math.floor((view.x - roof.left) / roof.step));
    const end = Math.min(roof.heights.length, Math.ceil((view.x + w - roof.left) / roof.step));
    let lowest = view.y;
    for (let i = first; i < end && lowest < view.y + h; i++) {
      if (roof.heights[i] > lowest) lowest = roof.heights[i];
    }
    // The native long quad is capped at 12 pixels, plus its rounded anchor.
    this.airBottom = Math.min(view.y + h, lowest + (long ? 14 : 2));
    this.rect = view;
    this.includeDeposits(view.y);
  }

  includeDeposits(bottom: number) {
    const view = this.view;
    const height = Math.min(this.fullHeight, Math.max(1, Math.ceil((Math.max(this.airBottom, bottom) - view.y) * this.scaleY)));
    if (height === this.height) return;
    this.height = height;
    this.rect = height === this.fullHeight ? view : { ...view, height: height / (this.scaleY * view.step) };
  }
}

export function weatherRuntime(init: Extract<WeatherRequest, { type: 'weather-init' }>,
  matte: Promise<SkyMatte>, report: (value: WeatherReply) => void) {
  const { settings, terrain } = init;
  const canvas = init.canvas ?? new OffscreenCanvas(1, 1);
  const context = canvas.getContext('2d', { alpha: true });
  const wind = precipitationWind(init.seed);
  const deposits = new WeatherDeposits(settings, init.seed);
  let current = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let active: Extract<WeatherRequest, { type: 'weather-view' }> | undefined;
  let previousGround: { view: MatteRect; roof: Roof; revision: number; detail?: GroundRead } | undefined;
  const contactSurface = new WeatherSurface(terrain);
  let terrainRevision = 0;
  type GroundRead = { job: NonNullable<typeof active>; rect: MatteRect; roof: Roof;
    plan?: ReturnType<WeatherSurface['plan']>;
    optional?: boolean; material?: (x: number, y: number) => number | undefined };
  let waiting: GroundRead | undefined, deferredGround: GroundRead | undefined;
  let detailTimer: ReturnType<typeof setTimeout> | undefined;
  let maskCanvas: OffscreenCanvas | undefined;
  let particles: RainParticles | undefined;
  let paintArea: WeatherPaintArea, transformChanged = false;
  let frame = 0, frames = 0, masks = 0, expensive = 0, overBudget = 0;
  let sequence = 0, outstanding = 0, paintPending = false;
  let clockStart = 0, startFrame = 0, lastPaint = 0;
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
  function stop(id: number, keepView = false) {
    current = id;
    active = undefined;
    waiting = undefined;
    deferredGround = undefined;
    clearTimeout(detailTimer);
    if (!keepView) { particles = undefined; previousGround = undefined; }
    paintPending = false;
    clearTimeout(timer);
    timer = undefined;
  }

  function publish(state: WeatherReply['weather']) {
    if (!active || !particles) return;
    let metrics: WeatherReply['metrics'];
    if (samples && (samples.length >= 30 || state !== 'playing' || frames === 1)) {
      samples.sort((a, b) => a - b);
      metrics = { particles: particles.count, impacts: deposits.impacts, frames, masks, wind: wind(frame),
        p95: samples[Math.floor(samples.length * .95)] ?? 0, max: samples.at(-1) ?? 0 };
      samples.length = 0;
    }
    const bitmap = state === 'finished' ? undefined : canvas.transferToImageBitmap();
    if (bitmap) outstanding = ++sequence;
    report({ weather: state, id: active.id, frame: bitmap ? outstanding : undefined, rect: paintArea.rect,
      metrics, bitmap, hasDeposits: deposits.hasDeposits });
  }

  function draw() {
    const view = active!.view, ctx = context!;
    paintArea.includeDeposits(deposits.hasDeposits ? deposits.visibleBottom(view) : view.y);
    if (canvas.width !== paintArea.width) { canvas.width = paintArea.width; transformChanged = true; }
    if (canvas.height !== paintArea.height) { canvas.height = paintArea.height; transformChanged = true; }
    if (transformChanged) {
      ctx.imageSmoothingEnabled = false;
      ctx.setTransform(paintArea.scaleX, 0, 0, paintArea.scaleY, 0, 0);
      transformChanged = false;
    }
    particles!.draw(ctx);
  }

  function paint() {
    if (!active || !particles) return;
    // A frame and its world rectangle travel together. Never queue a second
    // bitmap while the main thread is still presenting (or discarding) one.
    if (outstanding) { paintPending = true; return; }
    paintPending = false;
    const now = performance.now();
    const target = startFrame + Math.floor((now - clockStart) * 0.06);
    // Discard a backlog if this worker was busy with terrain tiles.
    frame = Math.max(frame, target - 4);
    for (; frame < target; frame++) particles.tick(wind(frame), settings.duration < 0 || frame < settings.duration);
    if (settings.duration > 0 && frame >= settings.duration && !particles.count && !deposits.moving) {
      draw();
      publish(deposits.intersects(active.view) ? 'settled' : 'finished');
      return;
    }
    draw();
    frames++;
    const cost = performance.now() - now;
    samples?.push(cost);
    // A few milliseconds of work in this separate worker justify painting
    // less often. Freeze only when it repeatedly consumes over half of a
    // 60-Hz frame even at the reduced cadence.
    expensive = cost > 2 ? Math.min(4, expensive + 1) : Math.max(0, expensive - 1);
    overBudget = cost > 1000 / 120 ? overBudget + 1 : 0;
    if (active.still || overBudget >= 5) { publish('still'); return; }
    publish('playing');
    const fps = expensive >= 2 ? 15 : active.fading ? 20 : 30;
    lastPaint = Math.max(lastPaint + 1000 / fps, now);
    timer = setTimeout(paint, Math.max(0, lastPaint - performance.now()));
  }

  async function setView(job: Extract<WeatherRequest, { type: 'weather-view' }>) {
    const { view, id } = job;
    current = id;
    waiting = undefined;
    deferredGround = undefined;
    clearTimeout(detailTimer);
    if (!context) { stop(id); report({ weather: 'unavailable', id }); return; }
    if (settings.duration > 0 && job.gameFrame >= settings.duration && !deposits.intersects(view)) {
      stop(id); report({ weather: 'finished', id }); return;
    }
    const cached = previousGround;
    if (cached && particles && cached.revision === (job.terrainRevision ?? 0) &&
        cached.view.x === view.x && cached.view.y === view.y && cached.view.width === view.width &&
        cached.view.height === view.height && cached.view.step === view.step) {
      present(job, cached.roof, true);
      if (cached.detail && !job.still && (settings.duration < 0 || frame < settings.duration)) {
        deferredGround = { ...cached.detail, job };
        previousGround!.detail = deferredGround;
        scheduleDetail();
      }
      return;
    }
    const mask = weatherMaskRect(view);
    if ((job.terrainRevision ?? 0) !== terrainRevision) {
      terrainRevision = job.terrainRevision ?? 0;
      contactSurface.clear();
    }
    masks++;
    const capture = await matte;
    if (id !== current) return;
    const pendingGround = replacementGround(mask);
    const surface = pendingGround && await pendingGround;
    if (id !== current) return;
    const alpha = await capture.raster(mask);
    if (id !== current) return;
    const roof = rainRoof(view, mask, weatherCaptureAir(alpha, mask, terrain), terrain, surface);
    if (!roof) { stop(id); report({ weather: 'sheltered', id }); return; }
    const rect = mask;
    waiting = { job, rect, roof, material: surface };
    report({ weather: 'foreground', id, rect });
  }
  function pixels(rect: MatteRect, bitmap?: ImageBitmap) {
    if (!bitmap) return;
    maskCanvas ??= new OffscreenCanvas(1, 1);
    if (maskCanvas.width !== rect.width) maskCanvas.width = rect.width;
    if (maskCanvas.height !== rect.height) maskCanvas.height = rect.height;
    const ctx = maskCanvas.getContext('2d', { willReadFrequently: true })!;
    ctx.globalCompositeOperation = 'copy';
    ctx.drawImage(bitmap, 0, 0);
    return ctx.getImageData(0, 0, rect.width, rect.height).data;
  }
  function scheduleDetail() {
    clearTimeout(detailTimer);
    if (!deferredGround) return;
    detailTimer = setTimeout(() => {
      const ground = deferredGround;
      deferredGround = undefined;
      if (!ground || current !== ground.job.id) return;
      const plan = contactSurface.plan(ground.roof, ground.job.view, true);
      if (!plan.rects.length) return;
      waiting = { ...ground, plan, optional: true };
      report({ weather: 'foreground', id: current, rect: ground.rect, contacts: plan.rects });
    }, 450);
  }
  async function setForeground(reply: Extract<WeatherRequest, { type: 'weather-foreground' }>) {
    const { id, bitmap, contacts } = reply;
    try {
      const pending = waiting;
      if (current !== id || !pending) return;
      if (reply.failed) {
        waiting = undefined;
        if (!pending.optional) { stop(id); report({ weather: 'unavailable', id }); }
        return;
      }
      const { job, roof, rect } = pending;
      if (!pending.plan) {
        const rgba = pixels(rect, bitmap);
        if (rgba && !addForegroundRoof(roof, job.view, rect, rgba)) {
          stop(id); report({ weather: 'sheltered', id }); return;
        }
        pending.plan = contactSurface.plan(roof, job.view);
        if (pending.plan.rects.length) {
          report({ weather: 'foreground', id, rect, contacts: pending.plan.rects });
          return;
        }
      } else {
        const capture = await matte;
        for (const [i, r] of pending.plan.rects.entries()) {
          if (waiting !== pending) return;
          const alpha = await capture.raster(r);
          if (waiting !== pending) return;
          contactSurface.store(r, weatherCaptureAir(alpha, r, terrain), pixels(r, contacts?.[i]), pending.material);
        }
      }
      waiting = undefined;
      present(job, contactSurface.refine(roof, pending.plan.positions, (x, y) => allowsRain(terrain, x, y)));
      if (job.view.step >= 4 && !job.still && (!pending.optional || pending.plan.more)
          && (settings.duration < 0 || frame < settings.duration)) {
        deferredGround = pending;
        previousGround!.detail = pending;
        scheduleDetail();
      }
    } catch {
      if (current === id) {
        if (waiting?.optional) waiting = undefined;
        else { stop(id); report({ weather: 'unavailable', id }); }
      }
    } finally { bitmap?.close(); contacts?.forEach(image => image?.close()); }
  }
  function present(job: NonNullable<typeof active>, roof: Roof, reuseGround = false) {
    const { view } = job;
    previousGround = { view, roof, revision: job.terrainRevision ?? 0 };
    clearTimeout(timer);
    const ended = settings.duration > 0 && job.gameFrame >= settings.duration;
    if (!active || ended) {
      frame = startFrame = job.gameFrame;
      lastPaint = clockStart = performance.now();
      expensive = overBudget = 0;
    }
    const camera = job.camera ?? view;
    if (particles && reuseGround) {
      // Resuming the same terrain revision and world rectangle retains the
      // live contact heights, native grains and the bitmap's sampling grid.
      particles.camera = camera;
    } else if (particles) particles.move(view, roof, wind(frame), camera, !ended);
    else {
      particles = new RainParticles(settings, view, roof, init.seed, camera, deposits);
      if (!ended) particles.warm(wind(frame));
    }
    if (!reuseGround) {
      paintArea = new WeatherPaintArea(view, roof, settings.long);
      transformChanged = true;
    }
    active = job;
    paint();
  }
  function presented(ticket: number) {
    if (ticket !== outstanding) return;
    outstanding = 0;
    if (paintPending) paint();
  }
  function setCamera(id: number, camera: MatteRect, fading?: boolean) {
    if (active?.id === id && particles) {
      particles.camera = active.camera = camera;
      active.fading = fading;
      if (deferredGround) scheduleDetail();
    }
  }
  return { stop, setView, setCamera, setForeground, presented };
}
