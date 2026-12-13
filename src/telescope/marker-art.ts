import { copyMarkerSheet } from './marker-sheet';

type Matrix = [number, number, number, number, number, number];
type Plan = { width: number; height: number; matrix: Matrix };
type Request = { view: Plan; world?: Plan };

function planFor(m: DOMMatrix, width: number, height: number, screen: { width: number; height: number }): Request | undefined {
  const { a, b, c, d, e, f } = m;
  const ax = a * width, by = b * width, cx = c * height, dy = d * height;
  const left = Math.floor(e + Math.min(0, ax) + Math.min(0, cx)) - 1;
  const top = Math.floor(f + Math.min(0, by) + Math.min(0, dy)) - 1;
  const w = Math.ceil(e + Math.max(0, ax) + Math.max(0, cx)) + 1 - left;
  const h = Math.ceil(f + Math.max(0, by) + Math.max(0, dy)) + 1 - top;
  const wholeWorld = w <= 4096 && h <= 4096 && w * h <= 6 * 1024 * 1024;
  if (!wholeWorld && Math.hypot(a, b) >= 0.5) return;
  // Firefox rounds tiny antialiased sprites differently after even an integer
  // translation. The settled image must use the original device coordinates.
  const vw = Math.min(screen.width, w + left), vh = Math.min(screen.height, h + top);
  if (vw <= Math.max(0, left) || vh <= Math.max(0, top) || vw * vh > 16 * 1024 * 1024) return;
  return { view: { width: vw, height: vh, matrix: [a, b, c, d, e, f] },
    world: wholeWorld ? { width: w, height: h, matrix: [a, b, c, d, e - left, f - top] } : undefined };
}

function same(a: Plan | undefined, b: Plan) {
  return a && a.width === b.width && a.height === b.height && a.matrix.every((value, i) => Math.abs(value - b.matrix[i]) < 1e-9);
}

/** At overview zoom the entire marker layer fits in one bounded image. The
 * worker paints every sprite in world order. Close views keep native sprites.
 * Each bitmap carries its actual world transform, including rotation/flip. */
export function createMarkerArt(width: number, height: number, sheet: HTMLImageElement,
  buildCommands: (signal: AbortSignal) => Promise<Float64Array>, redraw: () => void) {
  const lifetime = new AbortController();
  let worker: Worker | undefined, pending: Request | undefined, active: Request | undefined;
  let frame: { plan: Plan; image: ImageBitmap } | undefined;
  let world: { inverse: DOMMatrix; image: ImageBitmap } | undefined;
  let ready: Promise<void> | undefined, finish: (() => void) | undefined;
  let disabled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = () => {
    disabled = true; clearTimeout(timer);
    lifetime.abort(); worker?.terminate(); worker = undefined;
    frame?.image.close(); frame = undefined;
    world?.image.close(); world = undefined; finish?.();
  };
  function pump() {
    if (!worker || active || !pending || same(frame?.plan, pending.view)) return;
    active = pending;
    clearTimeout(timer);
    timer = setTimeout(() => { dispose(); redraw(); }, 5000);
    try { worker.postMessage({ view: active.view, world: world ? undefined : active.world }); } catch { dispose(); redraw(); }
  }
  function request(plan: Request) {
    pending = plan;
    if (!ready) {
      ready = new Promise<void>(resolve => { finish = resolve; });
      timer = setTimeout(() => { dispose(); redraw(); }, 5000);
      void (async () => {
        const commands = await buildCommands(lifetime.signal);
        lifetime.signal.throwIfAborted();
        const source = await copyMarkerSheet(sheet);
        try {
          lifetime.signal.throwIfAborted();
          worker = new Worker(new URL('./marker-art-worker.ts', import.meta.url), { type: 'module' });
          worker.onerror = worker.onmessageerror = () => { dispose(); redraw(); };
          worker.onmessage = ({ data }) => {
            if (data.error || disabled || !active) {
              data.image?.close(); data.world?.close(); dispose(); redraw(); return;
            }
            clearTimeout(timer);
            if (data.world && active.world) world = { inverse: new DOMMatrix(active.world.matrix).inverse(), image: data.world };
            if (!frame || (pending && same(active.view, pending.view))) {
              frame?.image.close();
              frame = { plan: active.view, image: data.image };
            } else data.image.close();
            active = undefined; finish?.();
            redraw(); pump();
          };
          worker.postMessage({ commands, sheet: source }, [commands.buffer, source]);
          pump();
        } catch (error) { source.close(); throw error; }
      })().catch(() => { dispose(); redraw(); });
    } else pump();
    return ready;
  }
  return {
    prime(ctx: CanvasRenderingContext2D, matrix: DOMMatrix) {
      // Use the drawer's own transform precision and existing flip. Firefox
      // rounds its Canvas2D matrix before drawing the first marker frame.
      ctx.save();
      let plan: Request | undefined;
      try {
        ctx.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
        plan = planFor(ctx.getTransform(), width, height, ctx.canvas);
      } finally { ctx.restore(); }
      if (plan && !disabled) {
        const ready = request(plan);
        if (plan.world) return ready;
      }
    },
    draw(ctx: CanvasRenderingContext2D, moving: () => boolean) {
      if (disabled || ctx.globalAlpha !== 1) return false;
      const plan = planFor(ctx.getTransform(), width, height, ctx.canvas);
      // Regional images are exact only at their original camera. A scaled or
      // translated bitmap can lose tiny sprites between device pixels.
      if (!plan) { pending = undefined; return false; }
      const inMotion = moving();
      if (inMotion && !plan.world) { pending = undefined; return false; }
      // The complete overview already covers each intermediate camera. Drop
      // any queued view and request exact device pixels when motion stops.
      if (inMotion && world) pending = undefined;
      else request(plan);
      const exact = same(frame?.plan, plan.view);
      // Once a camera settles, draw its original sprites until the exact bitmap
      // is ready. A stale, resampled image must never replace the settled view.
      if (!exact && (!world || !inMotion)) return false;
      ctx.save();
      try {
        if (exact) {
          ctx.resetTransform();
          ctx.drawImage(frame!.image, 0, 0);
        } else {
          const m = world!.inverse;
          ctx.transform(m.a, m.b, m.c, m.d, m.e, m.f);
          ctx.drawImage(world!.image, 0, 0);
        }
      } finally { ctx.restore(); }
      return true;
    },
    dispose,
  };
}
