// @vitest-environment jsdom
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { createHash } from "node:crypto";
import { createPixelSceneTileSource, type SceneTileItem } from "../src/telescope/pixel-scene-tile-source";
import { beginSceneTransfer } from "../src/telescope/settled-scenes";
import type { WorldEdgeDetail } from "../src/telescope/world-edge-detail";

let OSD: any;
beforeAll(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return createCanvas(this.width || 1, this.height || 1).getContext("2d") as any;
  });
  OSD = (await import("openseadragon")).default;
  vi.stubGlobal("OpenSeadragon", OSD);
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, "createElement").mockImplementation(((name: string, options?: ElementCreationOptions) =>
    name === "canvas" ? createCanvas(1, 1) : createElement(name, options)) as any);
});
afterAll(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const hash = (ctx: any) => createHash("sha256")
  .update(ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data).digest("hex");

function fixture(maxCacheBytes?: number, dense = false, timeout = 3000) {
  const bitmapByKey = new Map<string, ImageBitmap>();
  for (const [key, color] of [["a", "#da701b"], ["b", "#248ac780"]]) {
    const image = createCanvas(36, 20) as any, ctx = image.getContext("2d");
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 36, 20);
    ctx.clearRect(7, 5, 9, 8);
    image.close = vi.fn();
    bitmapByKey.set(key, image);
  }
  const items: SceneTileItem[] = [
    { osdX: -900, osdY: -400, w: 360, h: 200, sceneKey: "a" },
    { osdX: -580, osdY: -330, w: 144, h: 80, sceneKey: "b" },
    { osdX: 490, osdY: 375, w: 72, h: 40, sceneKey: "a" },
    { osdX: 4200, osdY: 1450, w: 144, h: 80, sceneKey: "b" },
  ];
  if (dense) {
    for (let n = 0; n < 2000; n++)
      items.push({ osdX: -800 + n % 20, osdY: -350 + n % 40, w: 36, h: 20, sceneKey: "a" });
  }
  return tileFixture(items, bitmapByKey, maxCacheBytes, timeout);
}

function tileFixture(items: SceneTileItem[], bitmapByKey: Map<string, ImageBitmap>, maxCacheBytes?: number, timeout = 3000, edges?: WorldEdgeDetail) {
  const tiling = createPixelSceneTileSource({ items, bitmapByKey, generationId: 42, maxCacheBytes, edges });
  const { source } = tiling;
  const loader = new OSD.ImageLoader({ jobLimit: 8, timeout });
  let lastJob: any;
  const start = source.downloadTileStart;
  source.downloadTileStart = (job: any) => { lastJob = job; start(job); };
  function request(level: number, x = 0, y = 0) {
    let resolve!: () => void;
    const done = new Promise<void>(r => { resolve = r; });
    const callback = vi.fn((..._args: any[]) => resolve());
    loader.addJob({ source, src: source.getTileUrl(level, x, y), tile: { level, x, y }, callback });
    return { callback, job: lastJob, done };
  }
  async function read(level: number, x = 0, y = 0) {
    const req = request(level, x, y);
    await req.done;
    expect(req.callback).toHaveBeenCalledOnce();
    expect(req.callback.mock.calls[0][1]).toBeNull();
    return req.callback.mock.calls[0][0];
  }
  return { ...tiling, items, bitmapByKey, loader, request, read };
}

/** Draw all original artwork in one coordinate system and let the canvas
 * clip it. No spatial queries or per-scene rounding from the tiled renderer. */
function referenceTile(f: ReturnType<typeof fixture>, level: number, x: number, y: number) {
  const bounds = f.source.getTileBounds(level, x, y, true), scale = f.source.getLevelScale(level);
  const canvas = createCanvas(Math.ceil(bounds.width), Math.ceil(bounds.height)), ctx = canvas.getContext("2d");
  ctx.imageSmoothingEnabled = false;
  ctx.setTransform(scale, 0, 0, scale, -f.originX * scale - x * 512, -f.originY * scale - y * 512);
  for (const i of f.items) {
    const bitmap = f.bitmapByKey.get(i.sceneKey)!;
    ctx.drawImage(bitmap as any, 0, 0, bitmap.width, bitmap.height, i.osdX, i.osdY, i.w, i.h);
  }
  return ctx;
}

describe("scene artwork tiles through native canvas and installed OSD loader", () => {
  it('retires the old seed and repaints the new one into an empty scene surface before its markers', () => {
    const previous = globalThis.OffscreenCanvas;
    const drawer = {};
    const allocated: any[] = [];
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(width: number, height: number) {
        const events = new EventTarget();
        const target = Object.assign(createCanvas(width, height), {
          addEventListener: events.addEventListener.bind(events),
          removeEventListener: events.removeEventListener.bind(events),
          dispatchEvent: events.dispatchEvent.bind(events),
        });
        allocated.push(target);
        return target;
      }
    });
    const view = createCanvas(112, 70).getContext('2d');
    const item = { opacity: 1, imageToViewportCoordinates: (x: number, y: number) => ({ x, y }) };
    const viewport = { pixelFromPoint: ({ x, y }: { x: number; y: number }) => ({ x: x * .25 + .375, y: y * .25 - .125 }) };
    const layer = (generationId: number) => {
      const image = createCanvas(4, 4), ink = image.getContext('2d');
      ink.fillStyle = generationId === 1 ? '#cc3366' : '#6699cc7f';
      ink.fillRect(0, 0, generationId === 1 ? 4 : 2, 4);
      const items: SceneTileItem[] = Array.from({ length: 2050 }, (_, i) => ({
        osdX: (i % 64) * 5, osdY: Math.floor(i / 64) * 5, w: 4, h: 4, sceneKey: 'art',
      }));
      const redraw = vi.fn();
      const { source } = createPixelSceneTileSource({ generationId, items, redraw,
        bitmapByKey: new Map([['art', image as unknown as ImageBitmap]]), releaseBitmaps: () => {} });
      const paint = (capture: boolean) => {
        view.clearRect(0, 0, 112, 70);
        const draw = () => source.__drawViewport(view, item, viewport);
        if (capture) source.__paintSceneSurface(view, draw, drawer);
        else draw();
        view.fillStyle = generationId === 1 ? '#997722' : '#77996665';
        view.fillRect(generationId, generationId, 10, 14);
        return hash(view);
      };
      return { source, redraw, paint };
    };
    const old = layer(1), fresh = layer(2);
    let release: (() => void) | undefined;
    try {
      const empty = hash(view);
      const first = old.paint(true);
      expect(allocated).toHaveLength(1);
      release = beginSceneTransfer(drawer);
      old.source.destroy();
      expect(hash(allocated[0].getContext('2d'))).toBe(empty);
      const reference = fresh.paint(false);
      expect(reference).not.toBe(first);
      expect(fresh.paint(true)).toBe(reference);
      release();
      expect(fresh.paint(true)).toBe(reference);
      expect(allocated).toHaveLength(1);
      allocated[0].dispatchEvent(new Event('contextlost'));
      expect(old.redraw).not.toHaveBeenCalled();
      expect(fresh.redraw).toHaveBeenCalledOnce();
      expect(fresh.paint(true)).toBe(reference);
    } finally {
      release?.();
      old.source.destroy();
      fresh.source.destroy();
      vi.stubGlobal('OffscreenCanvas', previous);
    }
  });

  it('reuses the first exact scene without capturing later artwork or covering a live edge update', () => {
    const previous = globalThis.OffscreenCanvas;
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(width: number, height: number) {
        return Object.assign(createCanvas(width, height), { addEventListener: vi.fn() });
      }
    });
    const image = createCanvas(4, 4), ink = image.getContext('2d');
    ink.fillStyle = '#3697bc9a'; ink.fillRect(0, 0, 4, 4);
    const items: SceneTileItem[] = Array.from({ length: 2050 }, (_, i) => ({
      osdX: (i % 64) * 5, osdY: Math.floor(i / 64) * 5, w: 4, h: 4, sceneKey: 'art',
    }));
    const room = vi.fn((ctx: CanvasRenderingContext2D, x: number, y: number) => {
      ctx.fillStyle = '#ca79dd71'; ctx.fillRect(x, y, 4, 4);
    });
    items[24].drawRoom = room;
    let ready = false, border = false, color = '#ff2277', dx = .375;
    const edges = {
      bounds: { left: 0, top: 0, right: 340, bottom: 180 },
      beginFrame() {}, hasVisibleDetail: () => false, ready: () => ready,
      borders: {
        get revision() { return border ? 1 : 0; },
        regions: [{ left: -20, top: -20, right: 25, bottom: 25 }, { left: -5, top: -5, right: 25, bottom: 25 }],
        ready: () => border,
        viewport(ctx: CanvasRenderingContext2D) {
          if (border) { ctx.fillStyle = '#aec321'; ctx.fillRect(30, 30, 45, 45); }
        },
      },
      viewport(ctx: CanvasRenderingContext2D) { ctx.fillStyle = color; ctx.fillRect(92, 90, 18, 10); },
      dispose() {},
    } as unknown as WorldEdgeDetail;
    const { source } = createPixelSceneTileSource({ generationId: 9, items, edges, redraw: vi.fn(),
      canDraw: () => ready, bitmapByKey: new Map([['art', image as unknown as ImageBitmap]]) });
    const view = createCanvas(112, 70).getContext('2d');
    const item = { opacity: 1, imageToViewportCoordinates: (x: number, y: number) => ({ x, y }) };
    const viewport = { pixelFromPoint: ({ x, y }: { x: number; y: number }) => ({ x: x * .25 + dx, y: y * .25 - .125 }) };
    function paint(first = true) {
      view.clearRect(0, 0, 112, 70);
      const draw = () => source.__drawViewport(view, item, viewport);
      if (first) source.__paintSceneSurface(view, draw);
      else draw();
      return hash(view);
    }
    try {
      const empty = paint();
      expect(room).not.toHaveBeenCalled();
      ready = true;
      const pending = paint(false);
      expect(paint()).toBe(pending);
      expect(paint()).toBe(pending);
      expect(room).toHaveBeenCalledTimes(2);
      border = true;
      const reference = paint();
      expect(reference).not.toBe(pending);
      expect(room).toHaveBeenCalledTimes(2);
      view.fillStyle = 'red'; view.fillRect(0, 0, 112, 70);
      expect(paint()).toBe(reference);
      expect(room).toHaveBeenCalledTimes(2);
      color = '#5533cc';
      const changed = paint();
      expect(changed).not.toBe(reference);
      expect(room).toHaveBeenCalledTimes(2);
      expect(changed).toBe(paint(false));
      dx += .4;
      expect(paint()).toBe(paint(false));
      expect(room).toHaveBeenCalledTimes(5);
      ready = false;
      expect(paint()).toBe(empty);
      expect(source.__sceneFrameReady(112, 70)).toBe(false);
      source.destroy();
      expect(paint()).toBe(empty);
    } finally { source.destroy(); vi.stubGlobal('OffscreenCanvas', previous); }
  });

  it('keeps earlier overlapping sprites behind a material room during viewport and tile draws', async () => {
    const bitmapByKey = new Map<string, ImageBitmap>();
    const items: SceneTileItem[] = [];
    for (const [i, color] of ['#cf1724', '#3466f9aa', '#12886d88', '#fde51166'].entries()) {
      const bitmap = createCanvas(20, 20) as any;
      const paint = bitmap.getContext('2d');
      paint.fillStyle = color;
      paint.fillRect(0, 0, 20, 20);
      const item: SceneTileItem = { sceneKey: String(i), osdX: i * 12, osdY: 0, w: 20, h: 20 };
      if (i === 2) item.drawRoom = (ctx, x, y) => ctx.drawImage(bitmap, x, y);
      else bitmapByKey.set(item.sceneKey, bitmap);
      items.push(item);
    }
    const f = tileFixture(items, bitmapByKey);
    try {
      const view = createCanvas(f.width, f.height).getContext('2d');
      f.source.__drawViewport(view, { imageToViewportCoordinates: (x: number, y: number) => ({ x, y }) },
        { pixelFromPoint: (p: unknown) => p });
      const tile = await f.read(f.source.maxLevel);
      expect(hash(view)).toBe(hash(tile));
      expect(view.getImageData(78, 53, 1, 1).data[3]).toBeGreaterThan(0);
    } finally { f.source.destroy(); }
  });

  it.each([0.125, 0.725, 1, 1.75])("preserves native and resized artwork in the same camera at %s scale", scale => {
    const f = fixture(undefined, true);
    const actual = createCanvas(580, 370).getContext('2d');
    const reference = createCanvas(580, 370).getContext('2d');
    const dx = 0.375, dy = -0.125;
    try {
      f.source.__drawViewport(actual, { imageToViewportCoordinates: (x: number, y: number) => ({ x, y }) },
        { pixelFromPoint: ({ x, y }: { x: number; y: number }) => ({ x: x * scale + dx, y: y * scale + dy }) });
      reference.imageSmoothingEnabled = false;
      reference.setTransform(scale, 0, 0, scale, dx, dy);
      for (const item of f.items) {
        const image = f.bitmapByKey.get(item.sceneKey)!;
        reference.drawImage(image as any, 0, 0, image.width, image.height,
          item.osdX - f.originX, item.osdY - f.originY, item.w, item.h);
      }
      expect(hash(actual)).toBe(hash(reference));
    } finally { f.source.destroy(); }
  });

  it("schedules a border-only tile below native zoom and keeps authored scenes above the border", async () => {
    const edge = { x: 1540, y: 288 };
    const edges: WorldEdgeDetail = {
      setMaterialPreview() {},
      setEntranceMasks() {},
      beginFrame() {}, finishEdgeReveal() {}, hasVisibleDetail: () => false,
      prepare: async () => {},
      prefetch: async () => {},
      setNavigation() {}, ready: () => true,
      bounds: { left: 0, top: 0, right: 3000, bottom: 1000 },
      borders: {
        revision: 0,
        regions: [],
        ready: () => true,
        contains: b => edge.x >= b.left && edge.x < b.right && edge.y >= b.top && edge.y < b.bottom,
        viewport() {}, dispose() {},
        async tile(ctx, bounds, ox, oy) {
          if (!this.contains(bounds)) return;
          ctx.fillStyle = "#0d0e12";
          ctx.fillRect(edge.x - ox, edge.y - oy, 8, 8);
        },
      },
      viewport() {}, async tile() {}, dispose() {},
    };
    const scene = createCanvas(4, 4);
    const ctx = scene.getContext("2d");
    ctx.fillStyle = "#aa3300";
    ctx.fillRect(0, 0, 4, 4);
    for (const withScene of [false, true]) {
      const f = tileFixture(withScene ? [{ osdX: edge.x, osdY: edge.y, w: 4, h: 4, sceneKey: "a" }] : [],
        new Map([["a", scene as unknown as ImageBitmap]]), undefined, 3000, edges);
      try {
        const level = f.source.maxLevel - 1;
        expect(f.source.tileExists(level, 1, 0)).toBe(true);
        expect(f.source.tileExists(level, 0, 0)).toBe(false);
        const pixels = await f.read(level, 1, 0);
        const x = (edge.x - f.originX) / 2 - 512, y = (edge.y - f.originY) / 2;
        expect(Array.from(pixels.getImageData(x, y, 1, 1).data)).toEqual(withScene ? [170, 51, 0, 255] : [13, 14, 18, 255]);
      } finally { f.source.destroy(); }
    }
  });

  it("draws the authored preview while loading a visible placement once, then redraws its textured floor", async () => {
    const image = (color: string) => {
      const canvas = createCanvas(8, 8), ctx = canvas.getContext('2d');
      ctx.fillStyle = color; ctx.fillRect(0, 0, 8, 8);
      return canvas as unknown as ImageBitmap;
    };
    const preview = image('#ff0000'), floor = image('#00ff00');
    const images = new Map([['preview', preview]]);
    let done!: (bitmap: ImageBitmap) => void;
    const load = vi.fn(() => new Promise<ImageBitmap>(resolve => { done = resolve; }));
    const hidden = vi.fn(), redraw = vi.fn();
    let terrainReady = false;
    const { source } = createPixelSceneTileSource({ bitmapByKey: images, generationId: 8, redraw,
      canDraw: () => terrainReady, items: [
      { sceneKey: 'room', previewKey: 'preview', loadBitmap: load, osdX: 0, osdY: 0, w: 8, h: 8 },
      { sceneKey: 'west', previewKey: 'preview', loadBitmap: hidden, osdX: 250, osdY: 0, w: 8, h: 8 },
    ] });
    try {
      const ctx = createCanvas(10, 10).getContext('2d');
      const draw = () => source.__drawViewport(ctx, { imageToViewportCoordinates: (x: number, y: number) => ({ x, y }) },
        { pixelFromPoint: (p: { x: number; y: number }) => ({ x: p.x - 50, y: p.y - 50 }) });
      draw();
      expect(ctx.getImageData(2, 2, 1, 1).data[3]).toBe(0);
      expect(source.__sceneFrameReady(10, 10)).toBe(false);
      expect(load).not.toHaveBeenCalled();
      terrainReady = true;
      draw(); draw();
      expect(load).toHaveBeenCalledOnce();
      expect(hidden).not.toHaveBeenCalled();
      expect(source.__sceneFrameReady(10, 10)).toBe(false);
      expect([...ctx.getImageData(2, 2, 1, 1).data]).toEqual([255, 0, 0, 255]);
      images.set('room', floor); done(floor); await Promise.resolve();
      expect(redraw).toHaveBeenCalledOnce();
      expect(source.__sceneFrameReady(10, 10)).toBe(false);
      draw();
      expect(source.__sceneFrameReady(10, 10)).toBe(true);
      expect([...ctx.getImageData(2, 2, 1, 1).data]).toEqual([0, 255, 0, 255]);
    } finally { source.destroy(); }
  });

  it("waits for the real material pixels before caching an OSD tile", async () => {
    const canvas = createCanvas(8, 8), ctx = canvas.getContext('2d');
    ctx.fillStyle = '#123456'; ctx.fillRect(0, 0, 8, 8);
    let resolve!: (bitmap: ImageBitmap) => void;
    const work = new Promise<ImageBitmap>(done => { resolve = done; });
    const loadBitmap = vi.fn(() => work);
    const f = tileFixture([{ sceneKey: 'floor', osdX: 0, osdY: 0, w: 8, h: 8, loadBitmap }], new Map());
    try {
      const request = f.request(f.source.maxLevel);
      await Promise.resolve();
      expect(request.callback).not.toHaveBeenCalled();
      resolve(canvas as unknown as ImageBitmap);
      await request.done;
      const tile = request.callback.mock.calls[0][0];
      expect([...tile.getImageData(52, 52, 1, 1).data]).toEqual([18, 52, 86, 255]);
      expect(loadBitmap).toHaveBeenCalledOnce();
    } finally { f.source.destroy(); }
  });

  it("matches uninterrupted artwork at overview/detail levels and clipped right/bottom edges", async () => {
    const f = fixture();
    try {
      for (const [level, x, y] of [[9, 0, 0], [10, 0, 0], [10, 1, 0],
        [11, 2, 0], [12, 0, 0], [12, 1, 0], [13, 0, 0], [13, 1, 0], [13, 10, 3]]) {
        const actual = await f.read(level, x, y), expected = referenceTile(f, level, x, y);
        expect([actual.canvas.width, actual.canvas.height]).toEqual([expected.canvas.width, expected.canvas.height]);
        expect(hash(actual), `${level}/${x}/${y}`).toBe(hash(expected));
      }
      expect(f.loader.jobsInProgress).toBe(0);
      expect(f.source.__instantTerrain).toBeUndefined();
      expect(f.source.__instantCoverage).toBe(true);
      expect(f.source.instantCoverageExtraLevels).toBe(1);
      expect(f.source.instantCoverageTileBytes(9, 0, 0)).toBe(512 * 512 * 4);
      expect((await f.read(9)).canvas.width).toBe(Math.ceil(f.source.getTileBounds(9, 0, 0, true).width));
    } finally { f.source.destroy(); }
  });

  it.each([-35840, 0, 35840])('matches original room artwork across tile boundaries in world offset %i', async pw => {
    const art = await loadImage('lib/noita-telescope-vm/data/pixel_scenes/temple/altar_visual.png');
    const blank = createCanvas(1, 1);
    const items = [
      { osdX: pw - 1100.5, osdY: -700.5, w: art.width, h: art.height, sceneKey: 'altar' },
      { osdX: pw - 400.25, osdY: -270.25, w: art.width, h: art.height, sceneKey: 'altar' },
      { osdX: pw + 30, osdY: 510, w: 1, h: 1, sceneKey: 'blank' },
    ];
    const f = tileFixture(items, new Map<string, ImageBitmap>([['altar', art as any], ['blank', blank as any]]));
    try {
      for (const level of [f.source.maxLevel, f.source.maxLevel - 1, f.source.maxLevel - 2]) {
        const scale = f.source.getLevelScale(level);
        const stitched = createCanvas(Math.ceil(f.width * scale), Math.ceil(f.height * scale));
        const expected = createCanvas(stitched.width, stitched.height);
        const output = stitched.getContext('2d'), reference = expected.getContext('2d');
        reference.imageSmoothingEnabled = false;
        reference.setTransform(scale, 0, 0, scale, -f.originX * scale, -f.originY * scale);
        for (const item of items) reference.drawImage(f.bitmapByKey.get(item.sceneKey) as any,
          0, 0, item.w, item.h, item.osdX, item.osdY, item.w, item.h);
        for (let y = 0; y < Math.ceil(stitched.height / 512); y++)
          for (let x = 0; x < Math.ceil(stitched.width / 512); x++) {
            if (!f.source.tileExists(level, x, y)) continue;
            const tile = await f.read(level, x, y);
            output.drawImage(tile.canvas, x * 512, y * 512);
            tile.canvas.width = tile.canvas.height = 0;
          }
        expect(hash(output), `world ${pw}, level ${level}`).toBe(hash(reference));
        stitched.width = stitched.height = expected.width = expected.height = 0;
      }
    } finally { f.source.destroy(); }
  });

  it('does not request tiles whose only nearby artwork is outside their bounds', () => {
    const f = fixture();
    try {
      expect(f.source.tileExists(13, 1, 0)).toBe(true); // two pixels of the overlapping scene
      expect(f.source.tileExists(13, 2, 0)).toBe(false);
    } finally { f.source.destroy(); }
  });

  it.each([[14, 0, 0], [13, 11, 0], [13, 0, 4], [13, .5, 0], [13, -1, 0]])(
    'rejects invalid tile coordinates %i/%s/%s before allocating a canvas', async (level, x, y) => {
      const f = fixture(), rendered = f.source.sceneTileStats.rendered;
      try {
        expect(f.source.tileExists(level, x, y)).toBe(false);
        const req = f.request(level, x, y); await req.done;
        expect(req.callback.mock.calls[0][1]).toContain('Invalid scene tile coordinates');
        expect(f.source.sceneTileStats.rendered).toBe(rendered);
        expect(f.loader.jobsInProgress).toBe(0);
      } finally { f.source.destroy(); }
    },
  );

  it("replays completed zoom tiles without scene redraws after OSD destroys its canvas", async () => {
    const f = fixture();
    try {
      const first = await f.read(13), expected = hash(first);
      first.canvas.width = first.canvas.height = 1;
      for (let i = 0; i < 12; i++) {
        const replay = await f.read(13);
        expect(hash(replay)).toBe(expected);
        replay.canvas.width = replay.canvas.height = 1;
      }
      expect(f.source.sceneTileStats).toMatchObject({ rendered: 1, hits: 12, entries: 1 });
    } finally { f.source.destroy(); }
  });

  it("retains two coarse levels through bounded detail eviction", async () => {
    const f = fixture(3 * 512 * 512 * 4);
    try {
      const cutoff = f.source.getClosestLevel();
      await f.read(cutoff);
      await f.read(cutoff + 1);
      for (let x = 0; x < 11; x++) await f.read(13, x);
      expect(f.source.sceneTileStats.pinned).toBe(2);
      expect(f.source.sceneTileStats.bytes).toBeLessThanOrEqual(3 * 512 * 512 * 4);
      const rendered = f.source.sceneTileStats.rendered;
      await f.read(cutoff);
      await f.read(cutoff + 1);
      expect(f.source.sceneTileStats.rendered).toBe(rendered);
    } finally { f.source.destroy(); }
  });

  it("settles one aborted duplicate exactly once while the other consumer succeeds", async () => {
    const f = fixture();
    try {
      const first = f.request(13), second = f.request(13);
      first.job.abort();
      await second.done;
      expect(first.callback).toHaveBeenCalledOnce();
      expect(first.callback.mock.calls[0][1]).toContain("aborted");
      expect(second.callback).toHaveBeenCalledOnce();
      expect(second.callback.mock.calls[0][1]).toBeNull();
      expect(hash(second.callback.mock.calls[0][0])).toBe(hash(referenceTile(f, 13, 0, 0)));
      expect(f.loader.jobsInProgress).toBe(0);
      expect(f.source.sceneTileStats).toMatchObject({ rendered: 1, hits: 0 });
    } finally { f.source.destroy(); }
  });

  it("releases owned bitmaps/cache on removal while previously delivered pixels survive", async () => {
    const f = fixture(), bitmaps = [...f.bitmapByKey.values()];
    const ready = await f.read(13), expected = hash(ready);
    const pending = f.request(12);
    f.source.destroy();
    f.source.destroy();
    await Promise.resolve();
    expect(pending.callback).toHaveBeenCalledOnce();
    expect(pending.callback.mock.calls[0][1]).toBe("Scene layer removed");
    expect(f.loader.jobsInProgress).toBe(0);
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledOnce();
    expect(f.bitmapByKey.size).toBe(0);
    expect(f.source.sceneTileStats).toMatchObject({ bytes: 0, entries: 0 });
    expect(hash(ready)).toBe(expected);
    expect(f.source.tileExists(13, 0, 0)).toBe(false);
  });

  it('releases a shared layer without closing the artwork used by its successor', async () => {
    const f = fixture(), release = vi.fn(), shared = new Map(f.bitmapByKey);
    const old = createPixelSceneTileSource({ items: f.items, bitmapByKey: shared,
      generationId: 41, releaseBitmaps: release }).source;
    try {
      old.destroy(); old.destroy();
      expect(release).toHaveBeenCalledOnce();
      expect(shared.size).toBe(0);
      for (const image of f.bitmapByKey.values()) expect(image.close).not.toHaveBeenCalled();
      const pixels = await f.read(f.source.maxLevel, 0, 0);
      expect(hash(pixels)).toBe(hash(referenceTile(f, f.source.maxLevel, 0, 0)));
      expect(pixels.getImageData(0, 0, 512, 512).data.some((value: number, i: number) => i % 4 === 3 && value > 0)).toBe(true);
    } finally { f.source.destroy(); }
  });

  it("yields between dense scene batches, preserving pixels while letting camera work run", async () => {
    const f = fixture(undefined, true);
    try {
      const pending = f.request(9);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      expect(f.source.sceneTileStats.rendered).toBe(0);
      expect(pending.callback).not.toHaveBeenCalled();
      await pending.done;
      expect(hash(pending.callback.mock.calls[0][0])).toBe(hash(referenceTile(f, 9, 0, 0)));
      expect(f.source.sceneTileStats.chunks).toBeGreaterThanOrEqual(16);
      expect(f.source.sceneTileStats.rendered).toBe(1);
    } finally { f.source.destroy(); }
  });

  it("retires a real OSD timeout during yielded compositing without late completion or cache writes", async () => {
    const f = fixture(undefined, true, 1);
    try {
      const pending = f.request(9);
      await pending.done;
      expect(pending.callback.mock.calls[0][1]).toContain("timeout");
      await new Promise<void>(resolve => setTimeout(resolve, 5));
      expect(pending.callback).toHaveBeenCalledOnce();
      expect(f.loader.jobsInProgress).toBe(0);
      expect(f.source.sceneTileStats).toMatchObject({ rendered: 0, entries: 0 });
    } finally { f.source.destroy(); }
  });
});


it.each(['ordinary', 'room', 'preview', 'redraw', 'incomplete', 'no lease', 'no gate', 'resized', 'edges'] as const)(
  'refuses to reuse %s scene sources as immutable entrance crops', kind => {
    const image = createCanvas(kind === 'resized' ? 9 : 8, 8) as unknown as ImageBitmap;
    const piece: SceneTileItem = { osdX: 0, osdY: 0, w: 8, h: 8, sceneKey: 'mine' };
    if (kind === 'room') piece.drawRoom = vi.fn();
    if (kind === 'preview') piece.loadBitmap = vi.fn();
    const edges = kind === 'edges' ? { bounds: { left: 0, top: 0, right: 8, bottom: 8 },
      dispose: vi.fn() } as unknown as WorldEdgeDetail : undefined;
    const { source } = createPixelSceneTileSource({
      items: [piece], generationId: 42, entranceBackdrop: kind !== 'ordinary',
      canDraw: kind === 'no gate' ? undefined : () => true, edges,
      redraw: kind === 'redraw' ? vi.fn() : undefined,
      releaseBitmaps: kind === 'no lease' ? undefined : vi.fn(),
      bitmapByKey: kind === 'incomplete' ? new Map() : new Map([['mine', image]]),
    });
    expect(source.canReuseEntrancePixels).toBeUndefined();
    source.destroy();
  });
