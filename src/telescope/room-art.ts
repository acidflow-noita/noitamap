import { getMaterialAtlas } from './terrain-material-atlas';
import { sceneMaterialAt } from './scene-material-grid';
import { ensurePixelSceneData } from './scene-inputs';
import { loadSceneMaterialPainter, type TerrainScene, type TerrainSceneSource } from './terrain-scenes';
import { terrainMaterialColors } from './terrain-material-colors';
import { sceneArtists } from './scene-art-client';
import { pixelSceneConfig } from './scene-options';
import { useParallelPipeline } from './parallel-pipeline';

export type DrawRoom = (ctx: CanvasRenderingContext2D, x: number, y: number) => void;

// Include each source texel touched by the browser's sample footprint.
// Even with nearest filtering requested, some Canvas implementations use
// both neighboring texels and antialiased edges while reducing an image.
function texels(origin: number, scale: number, size: number, limit: number, dest: number[]) {
  dest.length = 0;
  const end = Math.min(limit, Math.ceil(origin + size * scale));
  let previous = -1;
  for (let i = Math.max(0, Math.floor(origin)); i < end; i++) {
    const center = Math.max(0, Math.min(size - 1, (i + 0.5 - origin) / scale - 0.5));
    const last = Math.min(size - 1, Math.floor(center) + 2);
    for (let j = Math.max(previous + 1, Math.floor(center) - 1); j <= last; j++) dest.push(j);
    previous = last;
  }
}

function surface(width: number, height: number) {
  const ctx = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('No 2D room painter');
  ctx.imageSmoothingEnabled = false;
  return ctx;
}

/** At full zoom-out, a 440×220 room occupies about eight display pixels.
 * Resolve those pixels at their actual world coordinates. Close views keep
 * a bounded set of native, unscaled images, including while panning. */
export async function createRoomArt(seed: number, current: () => boolean) {
  const paint = await loadSceneMaterialPainter();
  const color = terrainMaterialColors(getMaterialAtlas()!);
  const native = new Map<TerrainScene, OffscreenCanvasRenderingContext2D>();
  const templates = new Map<string, Promise<TerrainSceneSource>>();
  const xs: number[] = [], ys: number[] = [];
  let scratch: OffscreenCanvasRenderingContext2D | undefined, image: ImageData;

  // After the visible frame, let existing painters finish only rooms that
  // reached the camera. They never own the next frame. Limit speculative
  // work to two simultaneous jobs and keep it out of persistent storage.
  // The existing pool already checks device capacity. On configurations
  // without parallel generation, allow one idle job and a smaller cache.
  const parallel = useParallelPipeline();
  const painters = typeof requestIdleCallback === 'function' &&
    typeof cancelIdleCallback === 'function' ? sceneArtists(false) : undefined;
  const ready = new Map<TerrainScene, ImageBitmap>();
  const waiting = new Set<TerrainScene>();
  const inFlight = new Set<TerrainScene>();
  let started = false, closed = false, bytes = 0;
  const active = () => !closed && current();
  const budget = (parallel ? 56 : 40) * 1024 * 1024;
  let idle: number | undefined;
  const pump = async () => {
    while (painters && active() && !document.hidden && waiting.size) {
      const scene = waiting.values().next().value!;
      waiting.delete(scene);
      const size = scene.width * scene.height * 4;
      if (native.has(scene)) { bytes -= size; continue; }
      inFlight.add(scene);
      try {
        const result = await painters.paint(scene, seed, pixelSceneConfig, active, undefined, undefined, true);
        if (!result) break;
        if (active() && !native.has(scene)) ready.set(scene, result.bitmap);
        else result.bitmap.close();
      } finally {
        inFlight.delete(scene);
        // Cancellations and failed jobs don't own any retained pixels.
        if (!ready.has(scene)) bytes -= size;
      }
    }
  };
  const warm = (scene: TerrainScene) => {
    if (!painters || closed || inFlight.has(scene) || document.hidden) return;
    if (!waiting.has(scene)) {
      const size = scene.width * scene.height * 4;
      if (bytes + size > budget) return;
      waiting.add(scene);
      bytes += size;
    }
    if (started || idle !== undefined) return;
    idle = requestIdleCallback(() => {
      idle = undefined;
      if (!active() || document.hidden) return;
      started = true;
      void Promise.allSettled(parallel ? [pump(), pump()] : [pump()]).finally(() => { started = false; });
    });
  };

  function full(scene: TerrainScene, source: TerrainSceneSource) {
    let ctx = native.get(scene);
    if (ctx) native.delete(scene);
    if (!ctx || ctx.isContextLost?.()) {
      if (native.size >= 16) {
        const oldest = native.keys().next().value!;
        ctx = native.get(oldest);
        native.delete(oldest);
      }
      if (!ctx || ctx.isContextLost?.() || ctx.canvas.width !== source.width || ctx.canvas.height !== source.height)
        ctx = surface(source.width, source.height);
      const image = ctx.createImageData(source.width, source.height);
      image.data.set(paint(scene, source).pixels);
      ctx.putImageData(image, 0, 0);
    }
    native.set(scene, ctx);
    return ctx.canvas;
  }

  async function template(key: string): Promise<TerrainSceneSource> {
    const raw = await ensurePixelSceneData(key, { art: false });
    if (!raw || !ArrayBuffer.isView(raw.imgElement)) throw new Error('Missing room materials: ' + key);
    return { width: raw.width, height: raw.height, data: raw.imgElement };
  }

  const bind = async (scene: TerrainScene): Promise<DrawRoom> => {
    const key = scene.key;
    if (!templates.has(key)) templates.set(key, template(key));
    const source = await templates.get(key)!;
    const material = sceneMaterialAt(scene, source);
    const { width, height } = source;
    return (ctx, x, y) => {
      const cached = ready.get(scene);
      if (cached) { ctx.drawImage(cached, x, y); return; }
      const fast = native.get(scene);
      if (fast && !fast.isContextLost?.()) {
        native.delete(scene);
        native.set(scene, fast);
        ctx.drawImage(fast.canvas, x, y);
        return;
      }
      const m = ctx.getTransform();
      if (m.b || m.c || m.a <= 0 || m.d <= 0 || m.a >= 0.16 || m.d >= 0.16 || ctx.imageSmoothingEnabled) {
        ctx.drawImage(full(scene, source), x, y);
        return;
      }
      texels(m.e + m.a * x, m.a, width, ctx.canvas.width, xs);
      texels(m.f + m.d * y, m.d, height, ctx.canvas.height, ys);
      if (!xs.length || !ys.length) return;
      warm(scene);
      if (!scratch || scratch.canvas.width !== width || scratch.canvas.height !== height || scratch.isContextLost?.()) {
        scratch = surface(width, height);
        image = scratch.createImageData(width, height);
      }
      const data = image.data;
      for (const v of ys) for (const u of xs) {
        const p = (v * width + u) * 4, id = material(p / 4);
        if (id <= 0) { data[p + 3] = 0; continue; }
        const rgba = color(id, scene.x + u, scene.y + v);
        data[p] = rgba >>> 16 & 255;
        data[p + 1] = rgba >>> 8 & 255;
        data[p + 2] = rgba & 255;
        data[p + 3] = rgba >>> 24;
      }
      // At overview scale most source rows have no sampled texels. Use
      // the same full-size surface and device transform, copying only
      // the continuous strips we updated. Keep dense views to one copy.
      if (ys.length <= height / 5) {
        for (let i = 0; i < ys.length;) {
          const first = ys[i++];
          while (i < ys.length && ys[i] === ys[i - 1] + 1) ++i;
          scratch.putImageData(image, 0, 0, 0, first, width, ys[i - 1] - first + 1);
        }
      } else scratch.putImageData(image, 0, 0);
      ctx.drawImage(scratch.canvas, x, y);
    };
  };
  return { bind, close() {
    closed = true;
    if (idle !== undefined) cancelIdleCallback(idle);
    for (const bitmap of ready.values()) bitmap.close();
    ready.clear(); native.clear(); waiting.clear(); templates.clear();
  } };
}
