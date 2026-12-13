// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OpenSeadragon from 'openseadragon';
import { prepareSunPreviews, SunOverlay } from '../src/portals/suns/overlay';
import { SUNS, type SunEffect } from '../src/portals/suns/placements';
import { sunVisibility } from '../src/portals/suns/visibility';
import { SunFramePacing } from '../src/portals/suns/frame-pacing';
import { attachWeather } from '../src/sky/weather-layer';
import { startingPrecipitation } from '../src/sky/start-state';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SunResponse, SunRequest, SunWorker } from '../src/portals/suns/protocol';

const context = { transferFromImageBitmap: vi.fn() };
let overlay: SunOverlay | undefined;
let queue = new Map<number, FrameRequestCallback>(), sequence = 0;
beforeEach(() => {
  vi.stubGlobal('OpenSeadragon', OpenSeadragon);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context as any);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { queue.set(++sequence, cb); return sequence; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => queue.delete(id));
  context.transferFromImageBitmap.mockClear();
});
afterEach(() => { overlay?.destroy(); overlay = undefined; queue.clear(); document.body.replaceChildren(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const tick = (now: number) => { const work = [...queue.values()]; queue.clear(); work.forEach(cb => cb(now)); };
function setup(initialScale = 1, visible = true, enabled = true, effects: readonly SunEffect[] = ['sun', 'dark_sun']) {
  const canvas = document.createElement('div'); document.body.append(canvas);
  Object.defineProperties(canvas, { clientWidth: { value: 800 }, clientHeight: { value: 600 } });
  let scale = initialScale, x = SUNS[0].x, y = visible ? SUNS[0].y : 0;
  const handlers = new Map<string, (...args: any[]) => void>();
  const items: any[] = [];
  const requests: any[] = [];
  const viewer = { canvas, viewport: { pixelFromPoint: (p: { x: number; y: number }) => ({ x: (p.x - x) * scale + 400, y: (p.y - y) * scale + 300 }) },
    addHandler: (name: string, cb: (...args: any[]) => void) => { handlers.set(name, cb); return true; },
    removeHandler: (name: string) => handlers.delete(name),
    addTiledImage: vi.fn(options => { requests.push(options); }),
    world: { viewer: { tileCache: { getLoadedTilesFor: vi.fn().mockReturnValue([]) } },
      addHandler: vi.fn(), removeHandler: vi.fn(), requestTileInvalidateEvent: vi.fn(), getItemCount: () => items.length,
      getItemAt: (index: number) => items[index],
      setItemIndex: vi.fn((item, index) => { items.splice(items.indexOf(item), 1); items.splice(index, 0, item); }),
      removeItem: vi.fn(item => { const i = items.indexOf(item); if (i >= 0) items.splice(i, 1); }) },
  };
  const worker: SunWorker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null, onerror: null };
  const factory = vi.fn(() => worker);
  overlay = new SunOverlay(viewer, 618, factory, enabled, effects);
  const send = (data: SunResponse) => worker.onmessage!({ data } as MessageEvent<SunResponse>);
  const frames = () => vi.mocked(worker.postMessage).mock.calls.map(([data]) => data).filter((data): data is Extract<SunRequest, { type: 'frame' }> => data.type === 'frame');
  const reply = () => {
    const bitmap = { width: 512, height: 512, close: vi.fn() } as unknown as ImageBitmap;
    send({ type: 'frame', effect: frames().at(-1)!.effect, bitmap, stats: { particles: 7500, estimatedGPUBytes: 16e6,
      gpuMS: 1, cpuMS: 2, draws: frames().length, retainedSuns: 1, device: 'test', steps: 1, warm: frames().length === 1,
      outputSize: 512, outputPixels: 512 * 512 } });
    return bitmap;
  };
  const move = (zoom: number, sun = SUNS[0]) => { scale = zoom; x = sun.x; y = sun.y; handlers.get('update-viewport')!(); };
  return { canvas, handlers, worker, factory, frames, send, reply, move, viewer, requests, loadPatch(index = 0) {
    const item = { setOpacity: vi.fn() }; items.push(item); requests[index].success({ item }); return item;
  } };
}
describe('Sun transitions and resource lifetime', () => {
  it('adopts only the unlocked still already in the camera and fetches the other on entry', () => {
    const { viewer, canvas, factory, move } = setup(1, true, false);
    overlay!.destroy();
    expect(prepareSunPreviews(viewer, SUNS, [])).toBeUndefined();
    expect(prepareSunPreviews(viewer, SUNS, ['dark_sun'])?.size).toBe(0);
    expect(prepareSunPreviews(viewer, [SUNS[1]], ['sun'])?.size).toBe(0);
    const previews = prepareSunPreviews(viewer, SUNS, ['sun', 'dark_sun'])!;
    expect([...previews.keys()]).toEqual(['sun']);
    const early = previews.get('sun')!;
    expect(early.src).toContain('sun-preview.webp');
    expect(early.isConnected).toBe(false);
    overlay = new SunOverlay(viewer, 618, factory, false, ['sun', 'dark_sun'], SUNS, previews);
    expect(canvas.querySelector('[data-effect="sun"] img')).toBe(early);
    const other = canvas.querySelector<HTMLImageElement>('[data-effect="dark_sun"] img')!;
    expect(other.hasAttribute('src')).toBe(false);
    move(1, SUNS[1]);
    expect(other.src).toContain('dark-sun-preview.webp');
    expect(factory).not.toHaveBeenCalled();
  });

  it('skips offscreen and hidden opening previews', () => {
    const { viewer } = setup(1, false, false);
    expect(prepareSunPreviews(viewer, SUNS, ['sun', 'dark_sun'])?.size).toBe(0);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    expect(prepareSunPreviews(viewer, SUNS, ['sun', 'dark_sun'])).toBeUndefined();
  });

  it('skips projection on overview pans and resumes weather when zooming back in', () => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    const { viewer, handlers } = setup(1, true, false, ['sun']);
    const overlaysContainer = document.createElement('div');
    viewer.canvas.prepend(overlaysContainer);
    const bounds = new OpenSeadragon.Rect(-400, -300, 800, 600);
    const zoom = vi.fn(() => 2 ** -15), project = vi.fn(viewer.viewport.pixelFromPoint);
    const map = { ...viewer, viewer: { ...viewer, overlaysContainer }, viewport: {
      pixelFromPoint: project, getZoom: zoom, getBounds: () => bounds
    } };
    const worker = { postMessage: vi.fn() };
    const weather = attachWeather(map, worker as unknown as Worker, 8,
      startingPrecipitation(8, 0, new Date('2026-12-01T18:00:00Z'))!, {width: 70, pixels: new Uint32Array(70 * 48)}, 0)!;
    try {
      tick(1);
      handlers.get('viewport-change')!();
      expect(project).not.toHaveBeenCalled();
      expect(worker.postMessage).not.toHaveBeenCalled();
      zoom.mockReturnValue(1 / bounds.width);
      handlers.get('viewport-change')!();
      expect(project).toHaveBeenCalledTimes(3);
      expect(worker.postMessage.mock.calls.some(([request]) => request.type === 'weather-view')).toBe(true);
    } finally { weather.dispose(); }
  });
  it.each(['Sun first', 'weather first'])('paints snow below the Sun in either load order (%s)', order => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
    const { canvas, viewer, factory } = setup(1, true, false, ['sun']);
    if (order === 'weather first') overlay!.destroy();
    const overlaysContainer = document.createElement('div');
    canvas.prepend(overlaysContainer);
    const bounds = new OpenSeadragon.Rect(SUNS[0].x - 400, SUNS[0].y - 300, 800, 600);
    const map = { ...viewer, viewer: { ...viewer, overlaysContainer },
      viewport: { ...viewer.viewport, getZoom: () => 1 / bounds.width, getBounds: () => bounds } };
    const snow = startingPrecipitation(531092, 0, new Date('2026-12-05T03:00Z'))!;
    const weather = attachWeather(map, { postMessage: vi.fn() } as unknown as Worker,
      531092, snow, { width: 1, pixels: new Uint32Array(1) }, performance.now())!;
    try {
      tick(1);
      if (order === 'weather first') overlay = new SunOverlay(viewer, 531092, factory, false, ['sun']);
      const sun = canvas.querySelector('.noitamap-suns');
      const front = canvas.querySelector('[data-weather-type="snow"]');
      expect(front).toBeInstanceOf(HTMLCanvasElement);
      expect([...canvas.children]).toEqual([front, overlaysContainer, sun]);
      const bitmap = { width: 400, height: 300, close: vi.fn() } as unknown as ImageBitmap;
      weather.receive({ weather: 'playing', id: 1, frame: 1, bitmap,
        rect: { x: bounds.x, y: bounds.y, width: 400, height: 300, step: 2 } });
      expect(context.transferFromImageBitmap).toHaveBeenCalledWith(bitmap);
      expect(canvas.querySelector('[data-weather-state="playing"]')).toBe(front);
      expect([...canvas.children]).toEqual([front, overlaysContainer, sun]);
    } finally { weather.dispose(); }
  });
  it.each([
    { effects: [], art: ['moon.png', 'dark-moon.png'] },
    { effects: ['sun'], art: ['dark-moon.png'] },
    { effects: ['dark_sun'], art: ['moon.png'] },
    { effects: ['sun', 'dark_sun'], art: [] },
  ])('loads only the native foregrounds for the locked sites with $effects', ({ effects, art }) => {
    const test = setup(1, false, false, effects as SunEffect[]);
    expect(test.requests).toHaveLength(0);
    expect(test.factory).not.toHaveBeenCalled();
    for (const sun of SUNS) test.move(1, sun);
    expect(test.requests.map(request => request.tileSource.url.split('/').at(-1))).toEqual(art);
    expect([...test.canvas.querySelectorAll('[data-effect]')].map(node => (node as HTMLElement).dataset.effect)).toEqual(effects);
    expect(test.factory).not.toHaveBeenCalled();
  });
  it('keeps the selected Sun still when disabling animation and releases its worker', () => {
    const test = setup(); test.send({ type: 'ready', startupMS: 5 }); tick(1); test.reply();
    overlay!.setEnabled(false); test.move(1);
    const image = test.canvas.querySelector('img')!;
    expect(image.src).toContain('sun-preview.webp');
    expect(image.style.opacity).toBe('1');
    expect(test.canvas.querySelector('canvas')!.hidden).toBe(true);
    expect(test.worker.terminate).toHaveBeenCalledOnce();
    expect(test.requests).toHaveLength(0);
    expect(test.frames()).toHaveLength(1);
    expect(test.reply().close).toHaveBeenCalledOnce();
  });
  it('keeps the correct Sun still after a worker failure', () => {
    const test = setup(1, true, true, ['sun']);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    test.send({ type: 'error', message: 'GPU unavailable' });
    expect(test.canvas.querySelector('img')!.src).toContain('sun-preview.webp');
    expect(test.canvas.querySelector('canvas')!.hidden).toBe(true);
    expect(test.requests).toHaveLength(0);
    test.move(1, SUNS[1]);
    expect(test.requests[0].tileSource.url).toContain('dark-moon.png');
  });
  it('overrides the real map pixelation rule for Sun frames without changing terrain filtering', () => {
    const css = readFileSync(resolve('public/css/style.css'), 'utf8');
    const style = document.createElement('style');
    style.textContent = css.match(/\.openseadragon-canvas canvas,\s*\.openseadragon-canvas img\s*\{[^}]+\}/)![0];
    document.body.append(style);
    const test = setup(); test.canvas.classList.add('openseadragon-canvas');
    const terrain = document.createElement('canvas'); test.canvas.append(terrain);
    expect(getComputedStyle(terrain).imageRendering).toBe('pixelated');
    for (const image of test.canvas.querySelectorAll('.noitamap-suns img, .noitamap-suns canvas'))
      expect(getComputedStyle(image).imageRendering).toBe('auto');
  });
  it('does not start a worker at the surface, at world overview, or with animations disabled', () => {
    let test = setup(1, false); expect(test.factory).not.toHaveBeenCalled(); overlay!.destroy();
    test = setup(.01); expect(test.factory).not.toHaveBeenCalled();
    expect(test.canvas.querySelector('img')!.getAttribute('src')).toContain('sun-preview.webp'); overlay!.destroy();
    test = setup(1, true, false); expect(test.factory).not.toHaveBeenCalled();
    expect(test.canvas.querySelector('img')!.src).toContain('sun-preview.webp');
  });
  it('keeps the still visible until a real frame arrives, never queues overlapping work', () => {
    const test = setup(); expect(test.factory).toHaveBeenCalledOnce();
    test.send({ type: 'ready', startupMS: 20 }); tick(1); tick(20); tick(40);
    expect(test.frames()).toHaveLength(1);
    expect(test.canvas.querySelector('canvas')!.hidden).toBe(true);
    const bitmap = test.reply();
    expect(context.transferFromImageBitmap).toHaveBeenCalledWith(bitmap);
    expect(test.canvas.querySelector('canvas')!.hidden).toBe(false);
    expect(test.canvas.querySelector('img')!.style.opacity).toBe('0');
    expect(bitmap.close).toHaveBeenCalledOnce();
  });
  it('freezes and reprojects the same complete frame, then resumes without elapsed-time catch-up', () => {
    const test = setup(); test.send({ type: 'ready', startupMS: 20 }); tick(1); test.reply();
    const figure = test.canvas.querySelector('[data-effect="sun"]') as HTMLElement;
    test.move(.04); tick(10_000);
    expect(overlay!.stats().status).toBe('paused'); expect(test.frames()).toHaveLength(1);
    expect(figure.querySelector('canvas')!.hidden).toBe(false);
    expect(figure.querySelector('img')!.style.opacity).toBe('0');
    expect(figure.style.transform).toContain('matrix(0.04');
    test.move(1); tick(10_017);
    expect(test.frames()).toHaveLength(2); expect(test.frames()[1].elapsedMS).toBe(0);
    expect(test.factory).toHaveBeenCalledOnce();
  });
  it('uses an isolated additive initial fade so opaque cores do not flash transparent', async () => {
    const test = setup();
    const preview = test.canvas.querySelector('img')!;
    Object.defineProperties(preview, { complete: { value: true }, naturalWidth: { value: 512 } });
    vi.stubGlobal('CSS', { supports: () => true });
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    const animate = vi.fn(() => ({ finished: Promise.resolve(), cancel: vi.fn() }));
    vi.stubGlobal('Animation', class {});
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
    try {
      test.send({ type: 'ready', startupMS: 20 }); tick(1); test.reply();
      const figure = test.canvas.querySelector('[data-effect="sun"]') as HTMLElement;
      expect(figure.style.isolation).toBe('isolate');
      expect(figure.querySelector('canvas')!.style.mixBlendMode).toBe('plus-lighter');
      expect(animate.mock.calls.map(call => (call as any)[0])).toEqual([
        [{ opacity: 1 }, { opacity: 0 }], [{ opacity: 0 }, { opacity: 1 }],
      ]);
      await Promise.resolve(); await Promise.resolve();
      expect(figure.querySelector('canvas')!.style.mixBlendMode).toBe('normal');
    } finally { delete (HTMLElement.prototype as any).animate; }
  });
  it('requests each rounded 60 Hz tick and skips the intervening 120 Hz frames', () => {
    const test = setup();
    test.send({ type: 'ready', startupMS: 20 });
    tick(1);
    test.reply();
    for (let frame = 1; frame <= 60; frame++) {
      tick(1 + Math.round((frame - .5) * 1000 / 60));
      expect(test.frames()).toHaveLength(frame);
      tick(1 + Math.round(frame * 1000 / 60));
      expect(test.frames()).toHaveLength(frame + 1);
      test.reply();
    }
  });
  it('keeps animating at a lower cadence on slow devices instead of permanently freezing', () => {
    let clock = 1; vi.spyOn(performance, 'now').mockImplementation(() => clock);
    const test = setup(); test.send({ type: 'ready', startupMS: 20 }); tick(clock); clock += 60; test.reply();
    for (let i = 0; i < 30; i++) { tick(clock); clock += 80; test.reply(); }
    expect(overlay!.stats().status).toBe('animated'); expect(overlay!.stats().targetFPS).toBe(15);
    const count = test.frames().length; tick(clock + 1000); test.move(2); tick(clock + 2000);
    expect(test.frames()).toHaveLength(count + 1); // Still only one request in flight.
    expect(test.canvas.querySelector('canvas')!.hidden).toBe(false);
  });
  it('ignores cold startup and recovers cadence only after sustained fast frames', () => {
    const pacing = new SunFramePacing();
    pacing.observe(1000, true); expect(pacing.fps).toBe(60);
    for (let i = 0; i < 6; i++) pacing.observe(40, false);
    expect(pacing.fps).toBe(30);
    for (let i = 0; i < 44; i++) pacing.observe(5, false);
    expect(pacing.fps).toBe(30);
    pacing.observe(5, false); expect(pacing.fps).toBe(60);
  });
  it('uses different enter/exit thresholds, preventing flicker near the boundary', () => {
    const test = setup(.09); test.send({ type: 'ready', startupMS: 20 }); tick(1); test.reply();
    test.move(.07); expect(overlay!.stats().status).toBe('animated');
    test.move(.05); expect(overlay!.stats().status).toBe('paused');
    test.move(.07); expect(overlay!.stats().status).toBe('paused');
    test.move(.09); expect(overlay!.stats().status).toBe('animated');
  });
  it('retains each Sun image independently and uses a single worker when moving between them', () => {
    const test = setup(); test.send({ type: 'ready', startupMS: 20 }); tick(1); test.reply();
    test.move(1, SUNS[1]); tick(18); test.reply();
    expect(test.frames().map(f => f.effect)).toEqual(['sun', 'dark_sun']);
    expect([...test.canvas.querySelectorAll('canvas')].every(c => !c.hidden)).toBe(true);
    expect(test.factory).toHaveBeenCalledOnce();
    test.move(1); tick(35); expect(test.frames().at(-1)!.elapsedMS).toBe(0);
  });
  it('keeps the last image on failure, cancels hidden-tab work, and closes late bitmaps on teardown', () => {
    const test = setup(); test.send({ type: 'ready', startupMS: 20 }); tick(1); test.reply();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange')); tick(1000);
    expect(test.frames()).toHaveLength(1); expect(overlay!.stats().status).toBe('paused');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    test.send({ type: 'error', message: 'lost' });
    expect(overlay!.stats().error).toBe('lost'); expect(test.worker.terminate).toHaveBeenCalledOnce();
    expect(test.canvas.querySelector('canvas')!.hidden).toBe(false);
    overlay!.destroy(); const late = test.reply(); expect(late.close).toHaveBeenCalledOnce();
    expect(test.handlers.size).toBe(0); expect(test.canvas.children.length).toBe(0);
  });
  it('culls rotated/flipped frames and starts preparation just before the viewport edge', () => {
    const sun = { ...SUNS[0], x: 0, y: 0 };
    const camera = { a: 0, b: .1, c: -.1, d: 0, e: 900, f: 300 };
    expect(sunVisibility(sun, camera, 800, 600, false)).toMatchObject({ visible: false, animate: false, prepare: true });
    expect(sunVisibility(sun, { ...camera, e: 1300 }, 800, 600, false).prepare).toBe(false);
  });
});
