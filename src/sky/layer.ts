import { getTileData } from "../data_sources/tile_data";
import { MOON_BOUNDS, UPPER_MOON_MASK_URL } from "../portals/suns/moon-patches";
import type { MatteRect } from "./matte";
import type { SkySetup } from "./sky-worker";

const active = new WeakMap<object, { key: string; dispose(): void }>();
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

type Capture = { x: number; y: number; width: number; height: number };

function captureRegion(image: any, tile: any, capture: Capture): MatteRect {
  const source = image.source;
  const step = 2 ** (source.maxLevel - tile.level);
  const x =
    tile.x * source.getTileWidth(tile.level) -
    (tile.x ? source.tileOverlap : 0);
  const y =
    tile.y * source.getTileHeight(tile.level) -
    (tile.y ? source.tileOverlap : 0);
  const bounds = source.getTileBounds(tile.level, tile.x, tile.y, true);
  return {
    x: capture.x + x * step,
    y: capture.y + y * step,
    step,
    width: Math.ceil(bounds.width),
    height: Math.ceil(bounds.height),
  };
}

export function showSeededSky(
  viewer: any,
  seed: number,
  ngPlus: number,
  startedAt: number,
) {
  if (
    !viewer?.world ||
    typeof Worker !== "function" ||
    typeof OffscreenCanvas !== "function" ||
    typeof DecompressionStream !== "function"
  )
    return;
  const key = JSON.stringify([seed, ngPlus, Math.floor(startedAt / 3600000)]);
  if (active.get(viewer)?.key === key) return;
  clearSeededSky(viewer);
  const captures = new Map<string, Capture>();
  for (const entry of getTileData("dynamic-main-branch")) {
    const d = JSON.parse(entry.dziContent).Image;
    captures.set(entry.url.replace(/\.dzi$/, "_files/"), {
      x: +d.TopLeft.X,
      y: +d.TopLeft.Y,
      width: +d.Size.Width,
      height: +d.Size.Height,
    });
  }
  const worker = new Worker(new URL("./sky-worker.ts", import.meta.url), {
    type: "module",
  });
  let disposed = false,
    ready = false,
    sequence = 0;
  type Paint = {
    id: number;
    type: "paint" | "moon";
    rect: MatteRect;
    stale: () => boolean;
    done: (bmp?: ImageBitmap) => void;
  };
  let current: Paint | undefined;
  const queue = new Map<number, Paint>();

  function dispatch() {
    if (disposed || current || !ready) return;
    for (const [id, task] of queue) {
      queue.delete(id);
      if (task.stale()) {
        task.done();
        continue;
      }
      current = task;
      worker.postMessage({ type: task.type, id, rect: task.rect });
      break;
    }
  }
  // OSD owns the original WebP and the two-pixel overlap. Add the missing
  // sky contribution to a working copy of that same tile. At reduced zoom
  // the capture already includes the foreground's weighted contribution.
  async function apply(event: any) {
    const source = event.tiledImage?.source;
    const base = captures.get(source?.tilesUrl);
    const moon = source?.url === UPPER_MOON_MASK_URL;
    if (!ready || (!base && !moon) || event.outdated()) return;
    const rect = base ? captureRegion(event.tiledImage, event.tile, base) :
      { ...MOON_BOUNDS.sun, height: MOON_BOUNDS.sun.width, step: 1 };
    if (rect.y >= 512 || rect.y + rect.height * rect.step <= -31744) return;
    const id = ++sequence;
    const bmp = await new Promise<ImageBitmap | undefined>((done) => {
      queue.set(id, { id, rect, type: moon ? "moon" : "paint", stale: event.outdated, done });
      dispatch();
    });
    if (!bmp) return;
    try {
      if (disposed || event.outdated()) return;
      const ctx = await event.getData("context2d");
      if (disposed || event.outdated()) return;
      ctx.save();
      try {
        // The upper Moon's authored scene contains only the Moon and open sky.
        // Filtering a second copy of its silhouette leaves the baked rim visible.
        ctx.globalCompositeOperation = moon ? "copy" : "lighter";
        ctx.drawImage(bmp, 0, 0);
      } finally {
        ctx.restore();
      }
    } finally {
      bmp.close();
    }
  }
  const refresh = () => {
    for (let i = 0; i < viewer.world.getItemCount(); i++) {
      const item = viewer.world.getItemAt(i);
      if (captures.has(item.source?.tilesUrl) || item.source?.url === UPPER_MOON_MASK_URL)
        void item.requestInvalidate(true);
    }
  };
  function dispose() {
    if (disposed) return;
    disposed = true;
    active.delete(viewer);
    worker.terminate();
    current?.done();
    current = undefined;
    for (const task of queue.values()) task.done();
    queue.clear();
    viewer.removeHandler("map-change-start", dispose);
    viewer.removeHandler("before-destroy", dispose);
    viewer.removeHandler("tile-invalidated", apply);
    if (ready && !viewer.isDestroyed?.()) refresh();
  }
  const fail = (error: unknown) => {
    if (!disposed) {
      console.warn("[Sky] Cannot paint capture", error);
      dispose();
    }
  };
  worker.onerror = (event) => fail(event.message);
  worker.onmessageerror = () => fail("Unreadable tile");
  worker.onmessage = ({ data }) => {
    if (data.error && data.id === undefined) {
      fail(data.error);
      return;
    }
    if (data.ready && !disposed) {
      ready = true;
      viewer.addHandler("tile-invalidated", apply);
      refresh();
    } else if (current && data.id === current.id) {
      current.done(data.bitmap);
      current = undefined;
      dispatch();
    } else data.bitmap?.close();
  };
  active.set(viewer, { key, dispose });
  viewer.addHandler("map-change-start", dispose);
  viewer.addHandler("before-destroy", dispose);
  const setup: SkySetup = { seed, ngPlus, startedAt };
  worker.postMessage({ type: "start", setup });
}
