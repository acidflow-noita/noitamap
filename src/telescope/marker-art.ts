import { copyMarkerSheet, type MarkerSheet } from './marker-sheet';
import { useParallelPipeline } from './parallel-pipeline';
import { planFor, type Plan, type Request } from './marker-plan';
import type { MarkerTable } from './marker-records';
import type { Overview, OverviewHint } from './marker-overview';

declare const OpenSeadragon: any;

function same(a: Plan | undefined, b: Plan) {
  return a && a.width === b.width && a.height === b.height && a.matrix.every((value, i) => Math.abs(value - b.matrix[i]) < 1e-9);
}

// Only a completed painter can lend its CPU copy of the immutable sprite
// sheet to another seed. Never enqueue a new seed behind an old draw.
let idle: { worker: Worker; sheet: MarkerSheet; expiry: ReturnType<typeof setTimeout> } | undefined;

function takePainter(sheet: MarkerSheet) {
  if (!idle) return;
  const previous = idle;
  idle = undefined;
  clearTimeout(previous.expiry);
  if (previous.sheet === sheet) return previous.worker;
  previous.worker.terminate();
}

function retainPainter(worker: Worker, sheet: MarkerSheet) {
  if (idle) { worker.terminate(); return; }
  const retire = () => {
    if (idle?.worker !== worker) return;
    clearTimeout(idle.expiry);
    worker.terminate();
    idle = undefined;
  };
  worker.onmessage = worker.onerror = worker.onmessageerror = retire;
  idle = { worker, sheet, expiry: setTimeout(retire, 15000) };
}

/** A real seed edit can pay for the worker's first software copy while
 * the user types. Its next message uses the same ordered worker inbox. */
export async function warmMarkerPainter(sheet: MarkerSheet, signal: AbortSignal) {
  if (idle || signal.aborted || typeof createImageBitmap !== 'function') return;
  const bitmap = await copyMarkerSheet(sheet);
  if (idle || signal.aborted) { bitmap.close(); return; }
  let worker: Worker | undefined;
  try {
    worker = new Worker(new URL('./marker-art-worker.ts', import.meta.url), { type: 'module' });
    worker.postMessage({ prepare: true, sheet: bitmap }, [bitmap]);
    retainPainter(worker, sheet);
  } catch { bitmap.close(); worker?.terminate(); }
}

type FirstPaint = {
  worker: Worker; reply?: MessageEvent; overview: Overview;
};
type Take = (sheet: MarkerSheet, plan: Request) => FirstPaint | undefined;
const prepared = new WeakMap<MarkerTable, Take>();

function exact(a: Plan | undefined, b: Plan | undefined) {
  return a === b || (!!a && !!b && a.width === b.width && a.height === b.height &&
    a.matrix.every((value, i) => value === b.matrix[i]));
}

/** Give a fresh desktop marker projection one direct route to the usual
 * painter. Nothing becomes visible until the owning table and the actual
 * OSD camera have both been checked. A discarded hint owns no cache data. */
export function startOverview(viewer: any, sourceSheet: MarkerSheet | Promise<MarkerSheet>, signal: AbortSignal) {
  const osd = viewer?.viewer ?? viewer, vp = osd?.viewport, drawer = osd?.drawer;
  if (!vp || signal.aborted || drawer?.getType?.() !== 'canvas' || drawer.getSpriteRenderer ||
      vp.getRotation(true) || vp.getFlip() || !drawer.context?.getTransform().isIdentity ||
      typeof MessageChannel !== 'function' || typeof createImageBitmap !== 'function') return;
  const bounds = vp.getBoundsNoRotate(true), center = vp.getCenter(true);
  const { left, top, right } = vp.getMargins(), { width, height } = drawer.context.canvas;
  const scale = Math.max(1, vp.getContainerSize().x - (left + right)) / bounds.width;
  const density = OpenSeadragon.pixelDensityRatio || 1;
  if (!(scale > 0 && scale * density < .04) || width * height > 8 * 1024 * 1024) return;

  const { port1, port2 } = new MessageChannel();
  const hint: OverviewHint = { port: port1, camera: { width, height, x: bounds.x, y: bounds.y, scale, density,
    cx: center.x, cy: center.y, left, top } };
  // A cold load can finish layout before the sprite download. Let the
  // projection worker queue commands on the port while the sheet arrives.
  const available = sourceSheet instanceof Promise ? undefined : sourceSheet;
  const resident = available && takePainter(available);
  let submitted: MarkerSheet | undefined;
  const worker = resident ?? new Worker(new URL('./marker-art-worker.ts', import.meta.url), { type: 'module' });
  let reply: MessageEvent | undefined, closed = false;
  let owner: MarkerTable | undefined;
  const timeout = setTimeout(cancel, 5000);
  function detach() {
    clearTimeout(timeout);
    closed = true;
    if (owner) prepared.delete(owner);
    owner = undefined;
    signal.removeEventListener('abort', cancel);
  }
  function cancel() {
    if (closed) return;
    detach();
    worker.terminate();
    port2.close();
    reply?.data.image?.close();
    reply?.data.world?.close();
    reply = undefined;
  }
  signal.addEventListener('abort', cancel, { once: true });
  worker.onmessage = event => { reply = event; if (event.data.error) cancel(); };
  worker.onerror = worker.onmessageerror = cancel;
  void (async () => {
    const loaded = available ?? await sourceSheet;
    if (closed) return;
    const bitmap = resident ? undefined : await copyMarkerSheet(loaded);
    if (closed) { bitmap?.close(); return; }
    try {
      worker.postMessage({ port: port2, sheet: bitmap }, bitmap ? [port2, bitmap] : [port2]);
      submitted = loaded;
    } catch { bitmap?.close(); cancel(); }
  })().catch(cancel);
  return { hint, cancel, attach(table: MarkerTable, overview?: Overview) {
    if (closed) return;
    if (!overview || table.rotated.length !== overview.rotated.length ||
        table.rotated.some((value, i) => value !== overview.rotated[i])) return cancel();
    owner = table;
    prepared.set(table, (source, plan) => {
      // Never adopt a worker still copying the sheet. The ordinary draw
      // can win that race and needs its own live command channel.
      if (closed || source !== submitted || !exact(overview.plan.view, plan.view) || !exact(overview.plan.world, plan.world)) {
        cancel();
        return;
      }
      detach();
      return { worker, reply, overview };
    });
  } };
}

/** At overview zoom the entire marker layer fits in one bounded image. The
 * worker paints every sprite in world order. Close views keep native sprites.
 * Each bitmap carries its actual world transform, including rotation/flip. */
export function createMarkerArt(width: number, height: number, sheet: MarkerSheet,
  buildCommands: (signal: AbortSignal) => Promise<Float64Array>, redraw: () => void, share = useParallelPipeline(),
  initial?: { table: MarkerTable; use(overview: Overview): void }) {
  const lifetime = new AbortController();
  let worker: Worker | undefined, pending: Request | undefined, active: Request | undefined;
  let frame: { plan: Plan; image: ImageBitmap } | undefined;
  let world: { inverse: DOMMatrix; image: ImageBitmap } | undefined;
  let ready: Promise<void> | undefined, finish: (() => void) | undefined;
  let disabled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispose = (reuse = false) => {
    disabled = true; clearTimeout(timer);
    lifetime.abort();
    if (worker && reuse && share && frame && !active) retainPainter(worker, sheet);
    else worker?.terminate();
    worker = undefined;
    if (frame && frame.image !== world?.image) frame.image.close();
    frame = undefined;
    world?.image.close(); world = undefined; finish?.();
  };
  function pump() {
    if (!worker || active || !pending || same(frame?.plan, pending.view)) return;
    active = pending;
    clearTimeout(timer);
    timer = setTimeout(() => { dispose(); redraw(); }, 5000);
    const separate = !world && active.world !== active.view;
    try { worker.postMessage({ view: active.view, world: separate ? active.world : undefined }); } catch { dispose(); redraw(); }
  }
  function request(plan: Request) {
    pending = plan;
    if (!ready) {
      ready = new Promise<void>(resolve => { finish = resolve; });
      timer = setTimeout(() => { dispose(); redraw(); }, 5000);
      void (async () => {
        const early = initial && prepared.get(initial.table)?.(sheet, plan);
        const commands = early ? undefined : await buildCommands(lifetime.signal);
        lifetime.signal.throwIfAborted();
        const resident = early?.worker ?? (share ? takePainter(sheet) : undefined);
        const source = resident ? undefined : await copyMarkerSheet(sheet);
        try {
          lifetime.signal.throwIfAborted();
          worker = resident ?? new Worker(new URL('./marker-art-worker.ts', import.meta.url), { type: 'module' });
          worker.onerror = worker.onmessageerror = () => { dispose(); redraw(); };
          worker.onmessage = ({ data }) => {
            if (data.error || disabled || !active) {
              data.image?.close(); data.world?.close(); dispose(); redraw(); return;
            }
            clearTimeout(timer);
            if (!world && active.world) {
              const image = active.view === active.world ? data.image : data.world;
              if (image) world = { inverse: new DOMMatrix(active.world.matrix).inverse(), image };
            }
            if (!frame || (pending && same(active.view, pending.view))) {
              if (frame && frame.image !== world?.image) frame.image.close();
              frame = { plan: active.view, image: data.image };
            } else if (data.image !== world?.image) data.image.close();
            active = undefined; finish?.();
            redraw(); pump();
          };
          if (early) {
            initial!.use(early.overview);
            active = plan;
            if (early.reply) worker.onmessage(early.reply);
            return;
          }
          if (!commands) throw new Error('Missing marker commands');
          worker.postMessage({ commands, sheet: source }, source ? [commands.buffer, source] : [commands.buffer]);
          pump();
        } catch (error) { source?.close(); throw error; }
      })().catch(() => { dispose(); redraw(); });
    } else pump();
    return ready;
  }
  return {
    matches(ctx: CanvasRenderingContext2D) {
      if (!share || disabled || !frame || ctx.globalAlpha !== 1) return false;
      const plan = planFor(ctx.getTransform(), width, height, ctx.canvas, share);
      return !!plan && !!same(frame.plan, plan.view);
    },
    // Only for a visible navigation layer. Keep projecting the live sprites
    // until the worker has the exact device pixels for this new camera.
    // A failed or disabled worker must always allow the local draw.
    preparing(ctx: CanvasRenderingContext2D) {
      if (!share || disabled || !worker || ctx.globalAlpha !== 1) return false;
      const plan = planFor(ctx.getTransform(), width, height, ctx.canvas, share);
      if (!plan) return false;
      request(plan);
      return !disabled && !same(frame?.plan, plan.view);
    },
    prime(ctx: CanvasRenderingContext2D, matrix: DOMMatrix) {
      // Use the drawer's own transform precision and existing flip. Firefox
      // rounds its Canvas2D matrix before drawing the first marker frame.
      ctx.save();
      let plan: Request | undefined;
      try {
        ctx.transform(matrix.a, matrix.b, matrix.c, matrix.d, matrix.e, matrix.f);
        plan = planFor(ctx.getTransform(), width, height, ctx.canvas, share);
      } finally { ctx.restore(); }
      if (plan && !disabled) {
        const ready = request(plan);
        if (plan.world) return ready;
      }
    },
    draw(ctx: CanvasRenderingContext2D, moving: () => boolean) {
      if (disabled || ctx.globalAlpha !== 1) return false;
      const plan = planFor(ctx.getTransform(), width, height, ctx.canvas, share);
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
    dispose: () => dispose(true),
  };
}
