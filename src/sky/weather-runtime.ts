import type { MatteRect, SkyMatte } from './matte';
import { RainParticles, rainRoof, weatherMaskRect, type RainTerrain } from './weather-particles';
import { precipitationWind, type RainSettings } from './start-state';

export type WeatherRequest =
  | { type: 'weather-init'; canvas?: OffscreenCanvas; settings: RainSettings; terrain: RainTerrain; seed: number; metrics: boolean }
  | { type: 'weather-view'; view: MatteRect; id: number; still: boolean; gameFrame: number }
  | { type: 'weather-stop'; id: number };
export type WeatherReply = {
  weather: 'playing' | 'still' | 'sheltered' | 'finished' | 'unavailable';
  id: number;
  bitmap?: ImageBitmap;
  metrics?: { particles: number; frames: number; p95: number; max: number };
};

export function weatherRuntime(init: Extract<WeatherRequest, { type: 'weather-init' }>,
  matte: Promise<SkyMatte>, report: (value: WeatherReply) => void) {
  const { settings, terrain } = init;
  const canvas = init.canvas ?? new OffscreenCanvas(1, 1);
  const ctx = canvas.getContext('2d', { alpha: true });
  const wind = precipitationWind(init.seed);
  let current = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let expensive = 0, reduced = false;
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
    clearTimeout(timer);
    timer = undefined;
  }
  async function setView(job: Extract<WeatherRequest, { type: 'weather-view' }>) {
    const { view, id, still } = job;
    stop(id);
    if (!ctx) { report({ weather: 'unavailable', id }); return; }
    if (settings.duration > 0 && job.gameFrame >= settings.duration) { report({ weather: 'finished', id }); return; }
    const rect = weatherMaskRect(view);
    const alpha = await (await matte).raster(rect);
    if (id !== current) return;
    const surface = await replacementGround(rect);
    if (id !== current) return;
    const roof = rainRoof(view, rect, alpha, terrain, surface);
    if (!roof) { report({ weather: 'sheltered', id }); return; }
    const startTime = performance.now();
    let frame = job.gameFrame;
    canvas.width = view.width;
    canvas.height = view.height;
    const particles = new RainParticles(settings, view, roof, init.seed ^ view.x ^ (view.y << 12));
    particles.warm(wind(frame), frame);
    let frames = 0;
    const samples: number[] | undefined = init.metrics ? [] : undefined;
    let published: WeatherReply['weather'] | undefined;
    function publish(state: WeatherReply['weather']) {
      if (state === published && !(samples && samples.length >= 30)) return;
      published = state;
      let metrics: WeatherReply['metrics'];
      if (samples) {
        samples.sort((a, b) => a - b);
        metrics = { particles: particles.count, frames, p95: samples[Math.floor(samples.length * .95)] ?? 0,
          max: samples[samples.length - 1] ?? 0 };
        samples.length = 0;
      }
      const bitmap = !init.canvas && state === 'still' ? canvas.transferToImageBitmap() : undefined;
      report({ weather: state, id, metrics, bitmap });
    }
    let lastPaint = startTime;
    function paint() {
      if (id !== current) return;
      const now = performance.now();
      const target = job.gameFrame + Math.floor((now - startTime) * 0.06);
      // Drop missed updates if bulk terrain painting occupied this worker.
      // Never replay a backlog at the expense of the next map tile.
      frame = Math.max(frame, target - 3);
      for (; frame < target; frame++) {
        particles.tick(wind(frame), settings.duration < 0 || frame < settings.duration);
      }
      if (settings.duration > 0 && frame >= settings.duration && particles.count === 0) {
        publish('finished'); return;
      }
      particles.draw(ctx!);
      frames++;
      const cost = performance.now() - now;
      samples?.push(cost);
      expensive = cost > 2 ? expensive + 1 : Math.max(0, expensive - 1);
      // A short burst of texture decoding is common when opening a view.
      // Sustained over-budget work falls back to a single painted sample.
      reduced ||= expensive >= 3 || cost >= 8;
      if (still || reduced || !init.canvas) { publish('still'); return; }
      publish('playing');
      lastPaint = Math.max(lastPaint + 1000 / 30, now);
      timer = setTimeout(paint, Math.max(0, lastPaint - performance.now()));
    }
    paint();
  }
  return { stop, setView };
}
