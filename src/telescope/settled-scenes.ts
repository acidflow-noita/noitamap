type Frame = {
  canvas: OffscreenCanvas;
  matrix: DOMMatrix;
  ready: boolean;
  clipped: boolean;
  revision: number;
  context: OffscreenCanvasRenderingContext2D;
};

/** A single exact scene surface can be prepared while the marker thread
 * paints the resting camera. Yield between batches of native drawImage
 * calls so a second gesture needn't wait behind the entire scene list. */
export function settledScenes(redraw: () => void, revision = () => 0) {
  let frame: Frame | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failed = false;
  let captured = false;
  let firstLayer: CanvasRenderingContext2D | undefined;
  function matches(ctx: CanvasRenderingContext2D) {
    if (!frame || ctx.canvas.width !== frame.canvas.width || ctx.canvas.height !== frame.canvas.height ||
        ctx.globalAlpha !== 1) return false;
    const m = ctx.getTransform(), a = frame.matrix;
    return m.a === a.a && m.b === a.b && m.c === a.c && m.d === a.d && m.e === a.e && m.f === a.f;
  }
  function clear() {
    clearTimeout(timer);
    if (frame) frame.canvas.width = frame.canvas.height = 0;
    frame = undefined;
  }
  function fail() { failed = true; clear(); redraw(); }
  function create(ctx: CanvasRenderingContext2D, clipped: boolean) {
    const canvas = new OffscreenCanvas(ctx.canvas.width, ctx.canvas.height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('No scene surface');
    const owner: Frame = frame = { canvas, context, matrix: ctx.getTransform(), ready: false, clipped, revision: revision() };
    context.imageSmoothingEnabled = false;
    canvas.addEventListener('contextlost', () => { if (owner === frame) fail(); }, { once: true });
    return owner;
  }
  return {
    // Only the first scene on the freshly cleared software pass owns all
    // its pixels. Markers and live terrain edges must stay outside the copy.
    onClearSurface(ctx: CanvasRenderingContext2D, draw: () => void) {
      const previous = firstLayer;
      firstLayer = ctx;
      try { draw(); } finally { firstLayer = previous; }
    },
    canCapture(ctx: CanvasRenderingContext2D) {
      return firstLayer === ctx && !failed && ctx.globalAlpha === 1 && !ctx.isContextLost?.();
    },
    capture(ctx: CanvasRenderingContext2D, refresh = false) {
      // Several tile and marker updates can repeat the initial exact
      // camera. Snapshot it once per border revision, within the same single
      // frame budget used by the asynchronous painter after navigation.
      if ((!refresh && (captured || frame)) || firstLayer !== ctx || failed || ctx.isContextLost?.() ||
          ctx.canvas.width * ctx.canvas.height > 8 * 1024 * 1024) return;
      captured = true;
      try {
        const owner = frame ?? create(ctx, true);
        if (refresh) owner.context.clearRect(0, 0, owner.canvas.width, owner.canvas.height);
        owner.context.drawImage(ctx.canvas, 0, 0);
        owner.revision = revision();
        owner.ready = true;
      } catch { fail(); }
    },
    refresh(ctx: CanvasRenderingContext2D, regions: [number, number, number, number][]) {
      // Copy integer device rectangles after rasterization. Applying an
      // extra clip to the sprites can change subpixel coverage in Firefox.
      ctx.save();
      try {
        ctx.resetTransform();
        const owner = frame;
        if (!owner?.clipped || owner.context.isContextLost?.()) throw new Error('Lost scene surface');
        for (const rect of regions) {
          owner.context.clearRect(...rect);
          owner.context.drawImage(ctx.canvas, ...rect, ...rect);
        }
        owner.revision = revision();
        ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.drawImage(owner.canvas, 0, 0);
        return true;
      } catch {
        ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        fail();
        return false;
      } finally { ctx.restore(); }
    },
    prepare(ctx: CanvasRenderingContext2D, start: boolean, paint: (target: CanvasRenderingContext2D) => () => boolean) {
      if (matches(ctx)) return !frame!.ready;
      clear();
      if (!start || failed || typeof OffscreenCanvas === 'undefined' || ctx.globalAlpha !== 1) return false;
      try {
        const owner = create(ctx, false), target = owner.context;
        target.setTransform(owner.matrix);
        const next = paint(target as unknown as CanvasRenderingContext2D);
        function batch() {
          if (owner !== frame) return;
          try {
            if (target.isContextLost?.()) return fail();
            if (!next()) { timer = setTimeout(batch, 0); return; }
            owner.ready = true;
            redraw();
          } catch { fail(); }
        }
        timer = setTimeout(batch, 0);
        return true;
      } catch { fail(); return false; }
    },
    draw(ctx: CanvasRenderingContext2D, clipped = false) {
      if (!frame?.ready || frame.clipped !== clipped || (clipped && firstLayer !== ctx) || !matches(ctx)) return false;
      if (frame.context.isContextLost?.()) { fail(); return false; }
      const changed = frame.revision !== revision();
      if (changed) {
        if (clipped) return 'refresh' as const;
        clear();
        return false;
      }
      ctx.save();
      try {
        ctx.resetTransform();
        ctx.drawImage(frame.canvas, 0, 0);
        return true;
      } catch { fail(); return false; }
      finally { ctx.restore(); }
    },
    clear,
  };
}
