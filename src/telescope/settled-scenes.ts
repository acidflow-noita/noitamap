type Frame = {
  canvas: OffscreenCanvas;
  matrix: DOMMatrix;
  ready: boolean;
};

/** A single exact scene surface can be prepared while the marker thread
 * paints the resting camera. Yield between batches of native drawImage
 * calls so a second gesture needn't wait behind the entire scene list. */
export function settledScenes(redraw: () => void) {
  let frame: Frame | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let failed = false;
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
  return {
    prepare(ctx: CanvasRenderingContext2D, start: boolean, paint: (target: CanvasRenderingContext2D) => () => boolean) {
      if (matches(ctx)) return !frame!.ready;
      clear();
      if (!start || failed || typeof OffscreenCanvas === 'undefined' || ctx.globalAlpha !== 1) return false;
      try {
        const { width, height } = ctx.canvas;
        const canvas = new OffscreenCanvas(width, height);
        const target = canvas.getContext('2d', { willReadFrequently: true });
        if (!target) return false;
        const owner: Frame = frame = { canvas, matrix: ctx.getTransform(), ready: false };
        target.imageSmoothingEnabled = false;
        target.setTransform(owner.matrix);
        const next = paint(target as unknown as CanvasRenderingContext2D);
        function batch() {
          if (owner !== frame) return;
          try {
            if (target!.isContextLost?.()) return fail();
            if (!next()) { timer = setTimeout(batch, 0); return; }
            owner.ready = true;
            redraw();
          } catch { fail(); }
        }
        canvas.addEventListener('contextlost', () => { if (owner === frame) fail(); }, { once: true });
        timer = setTimeout(batch, 0);
        return true;
      } catch { fail(); return false; }
    },
    draw(ctx: CanvasRenderingContext2D) {
      if (!frame?.ready || !matches(ctx)) return false;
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
