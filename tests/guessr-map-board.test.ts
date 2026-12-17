// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MapBoard } from "../src/guessr/map-board";
import { mapControls } from '../src/guessr/map-controls';
import { frameMap } from '../src/guessr/map-framing';
import { mapPose } from '../src/guessr/guess-map-replay';
import translationsDe from '../src/guessr/locales/de.json';
import { MAP_PIN_PATH, MAP_PIN_TIP, ANSWER_PIN_CENTER, GUESS_PIN_COLOR, ANSWER_PIN_COLOR, GUESS_PIN_HEIGHT, ANSWER_PIN_HEIGHT, PLAYER_PIN_HEIGHT, HIGHLIGHT_PIN_HEIGHT } from '../src/guessr/map-pin';

const harness = vi.hoisted(() => ({
  viewer: null as any,
  options: null as any,
}));
vi.mock("openseadragon", async (original) => {
  // Use the installed OSD camera math; tile networking/drawing is outside this
  // unit test. No browser is launched.
  const canvas = vi
    .spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue(null);
  const { default: OSD } = await original<any>();
  canvas.mockRestore();
  const create = (options: any) => {
    harness.options = options;
    const viewport = new OSD.Viewport({
      containerSize: new OSD.Point(
        options.element.clientWidth,
        options.element.clientHeight,
      ),
      contentSize: new OSD.Point(36352, 73728),
      animationTime: 0,
      degrees: 0,
    });
    return (harness.viewer = Object.assign(new OSD.EventSource(), {
      viewport,
      forceRedraw: vi.fn(),
      addTiledImage: (image: any) => queueMicrotask(() => image.success()),
      destroy: vi.fn(),
    }));
  };
  return {
    default: Object.assign(create, { Point: OSD.Point, Rect: OSD.Rect }),
  };
});

const bounds = { x: -17920, y: -31744, width: 36352, height: 73728 };
let width = 800,
  height = 400;
let observer: ResizeObserverCallback;
let board: MapBoard | undefined;
beforeEach(() => {
  width = 800;
  height = 400;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    () => width,
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    () => height,
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        observer = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(SVGSVGElement.prototype, "getScreenCTM", {
    configurable: true,
    value() {
      const [x, y, w, h] = this.getAttribute("viewBox").split(" ").map(Number);
      return { a: width / w, b: 0, inverse: () => ({ x, y, w, h }) };
    },
  });
  Object.defineProperty(SVGSVGElement.prototype, "createSVGPoint", {
    configurable: true,
    value() {
      return {
        x: 0,
        y: 0,
        matrixTransform(m: any) {
          return {
            x: m.x + (this.x / width) * m.w,
            y: m.y + (this.y / height) * m.h,
          };
        },
      };
    },
  });
});
afterEach(() => {
  board?.destroy();
  board = undefined;
  document.body.replaceChildren();
  delete (SVGSVGElement.prototype as any).getScreenCTM;
  delete (SVGSVGElement.prototype as any).createSVGPoint;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function fixture() {
  const mount = document.createElement("div");
  document.body.append(mount);
  mount.setPointerCapture = vi.fn();
  const guess = vi.fn((point) => board!.setMarkers(point));
  board = new MapBoard(mount, bounds, "", guess, {
    ...bounds,
    tileSize: 512,
    overlap: 2,
    maxLevel: 17,
    tiles: "/reference/",
  });
  await Promise.resolve();
  return { mount, guess, viewer: harness.viewer, board };
}
function camera() {
  const [x, y, width, height] = board!.svg
    .getAttribute("viewBox")!
    .split(" ")
    .map(Number);
  return { x, y, width, height };
}
function aligned(viewport: any) {
  const actual = viewport.getBounds(true),
    expected = camera();
  for (const key of ["x", "y", "width", "height"] as const)
    expect(actual[key]).toBeCloseTo(expected[key], 6);
}
function click(mount: HTMLElement, x: number, y: number) {
  for (const type of ["pointerdown", "pointerup"]) {
    const event = new MouseEvent(type, { clientX: x, clientY: y, button: 0 });
    Object.defineProperty(event, "pointerId", { value: 1 });
    mount.dispatchEvent(event);
  }
}

describe("guess-map camera", () => {
  it('refits a saved full-map replay to the current frame and keeps terrain and markers aligned after resize', async () => {
    width = 575; height = 254;
    const { board, viewer } = await fixture();
    const recorded = mapPose(frameMap(bounds, 920, 192, 'contain'), bounds);
    await board.setReplayPose(recorded);
    for (const [w, h] of [[575, 254], [320, 500]]) {
      width = w; height = h;
      observer([], {} as ResizeObserver);
      const view = camera(), expected = frameMap(bounds, w, h, 'contain');
      expect(view.width / view.height).toBeCloseTo(w / h, 8);
      // The stored center and zoom are quantized to fractions of a world pixel and a zoom step.
      expect(view.width / expected.width).toBeCloseTo(1, 3);
      expect(view.height / expected.height).toBeCloseTo(1, 3);
      aligned(viewer.viewport);
    }
  });
  it('shows an automatically submitted pin at the recorded zoom even if the last camera was elsewhere', async () => {
    const { board, viewer } = await fixture();
    const pose = mapPose({x: 9000, y: 12000, width: 1600, height: 900}, bounds);
    await board.setReplayPose(pose);
    const before = camera(), pin = {x:-15000, y:-14000};
    expect(pin.x).toBeLessThan(before.x);
    await board.setReplayPose(pose, undefined, pin);
    board.setPlayers([{id:'current',name:'Test',guess:pin}], {x:3000,y:5000}, () => {});
    for (const [w,h] of [[800,400],[360,500]]) {
      width=w; height=h; observer([], {} as ResizeObserver);
      const view = camera();
      expect((pin.x-view.x)*w/view.width).toBeGreaterThan(15);
      expect((pin.y-view.y)*h/view.height).toBeGreaterThan(35);
      expect(pin.x).toBeLessThan(view.x+view.width);
      expect(pin.y).toBeLessThan(view.y+view.height);
      expect(view.width).toBeLessThan(bounds.width/5);
      aligned(viewer.viewport);
    }
  });

  it('records settled user gestures and flushes an in-progress wheel burst before a guess', async () => {
    const { board, mount } = await fixture();
    vi.useFakeTimers();
    try {
      const moved = vi.fn(); board.recordViews(moved); board.zoom(2);
      const event = (type:string,x:number,y:number) => {
        const e = new MouseEvent(type,{clientX:x,clientY:y,button:0});
        Object.defineProperty(e,'pointerId',{value:1}); mount.dispatchEvent(e);
      };
      event('pointerdown',100,80);event('pointermove',135,95);event('pointermove',140,100);
      expect(moved.mock.calls.map(c=>c[1])).toEqual(['map-view','map-zoom-in']);
      event('pointerup',140,100);
      mount.dispatchEvent(new WheelEvent('wheel',{deltaY:-20,clientX:100,clientY:80}));
      mount.dispatchEvent(new WheelEvent('wheel',{deltaY:-10,clientX:100,clientY:80}));
      board.flushCamera();await vi.advanceTimersByTimeAsync(200);
      expect(moved.mock.calls.map(c=>c[1])).toEqual(['map-view','map-zoom-in','map-pan','map-zoom-in']);
      board.showEntireMap();expect(moved.mock.lastCall![1]).toBe('map-home');
      board.recordViews();board.zoom(2);expect(moved).toHaveBeenCalledTimes(5);
    } finally { vi.useRealTimers(); }
  });
  it('pans with global arrows without moving the guess and ignores typing, browser shortcuts and dialogs', async () => {
    const { board, mount, guess, viewer } = await fixture();
    board.setMarkers({ x: 1000, y: 2000 }); board.zoom(2);
    const before = camera();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));
    expect(camera().x).toBeGreaterThan(before.x); expect(guess).not.toHaveBeenCalled(); aligned(viewer.viewport);
    const panned = camera();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '+', ctrlKey: true, cancelable: true }));
    const input = document.createElement('input'); document.body.append(input);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    const dialog = document.createElement('dialog'); dialog.open = true; document.body.append(dialog);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true }));
    expect(camera()).toEqual(panned); dialog.remove();
    mount.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', cancelable: true, bubbles: true }));
    expect(guess).toHaveBeenCalledOnce();
    board.setLocked(true); const locked = camera();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true }));
    expect(camera()).toEqual(locked);
  });
  it.each([[800, 400], [340, 550], [300, 1000]])('shows the entire world from a %i×%i panel, including after result framing and resize', async (w, h) => {
    width = w; height = h;
    const { board, viewer } = await fixture();
    board.setMarkers({ x: 1000, y: 2000 }, { x: 1200, y: 2200 });
    board.zoom(3);
    const controls = mapControls(board);
    controls.querySelector<HTMLButtonElement>('[aria-label="Show entire map"]')!.click();
    const check = () => {
      const frame = camera();
      for (const x of [bounds.x, bounds.x + bounds.width]) for (const y of [bounds.y, bounds.y + bounds.height]) {
        expect((x - frame.x) / frame.width).toBeGreaterThanOrEqual(-1e-10);
        expect((x - frame.x) / frame.width).toBeLessThanOrEqual(1 + 1e-10);
        expect((y - frame.y) / frame.height).toBeGreaterThanOrEqual(-1e-10);
        expect((y - frame.y) / frame.height).toBeLessThanOrEqual(1 + 1e-10);
      }
      expect(frame.width / frame.height).toBeCloseTo(width / height);
      aligned(viewer.viewport);
    };
    check();
    [width, height] = [h, w]; observer([], {} as ResizeObserver);
    check();
  });

  it('enables centering for placed or restored pins and disables it when the guess is cleared', async () => {
    const { board, mount } = await fixture();
    const controls = mapControls(board);
    const center = controls.querySelector<HTMLButtonElement>('[aria-label="Center map on marker"]')!;
    expect(center.querySelector('.guess-pin-icon path')?.getAttribute('fill')).toBe(GUESS_PIN_COLOR);
    expect(center.disabled).toBe(true);
    click(mount, 300, 150);
    expect(center.disabled).toBe(false);
    board.setMarkers(null);
    expect(center.disabled).toBe(true);
    mount.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    expect(center.disabled).toBe(false);
    board.setMarkers(null, { x: 0, y: 0 });
    expect(center.disabled).toBe(true);
    const restored = { x: 1000, y: 2000 };
    board.setMarkers(restored); board.zoom(4);
    expect(center.disabled).toBe(false);
    center.click();
    expect(camera().x + camera().width / 2).toBeCloseTo(restored.x);
    expect(camera().y + camera().height / 2).toBeCloseTo(restored.y);
    const restoredControls = mapControls(board);
    expect(restoredControls.querySelector<HTMLButtonElement>('[aria-label="Center map on marker"]')!.disabled).toBe(false);
  });

  it('omits pin centering from read-only result maps', async () => {
    const { board } = await fixture();
    board.setMarkers({ x: 1000, y: 2000 }, { x: 0, y: 0 });
    const controls = mapControls(board, { readOnly: true });
    expect(controls.querySelector('[aria-label="Center map on marker"]')).toBeNull();
    expect(controls.querySelectorAll('button')).toHaveLength(3);
    expect(controls.querySelector('[aria-label="Show entire map"]')).not.toBeNull();
  });

  it('centres the solution target under the exact guess-pin tip through zoom changes', async () => {
    const { board } = await fixture(), point = { x: 1000, y: 2000 };
    board.setMarkers(point, point);
    const guess = board.svg.querySelector<SVGGElement>('[data-pin-kind="guess"]')!;
    const answer = board.svg.querySelector<SVGGElement>('[data-pin-kind="answer"]')!;
    expect(guess.getAttribute('fill')).toBe(GUESS_PIN_COLOR); expect(answer.getAttribute('fill')).toBe(ANSWER_PIN_COLOR);
    expect(guess.querySelector('path')?.getAttribute('d')).toBe(MAP_PIN_PATH);
    for (const circle of answer.querySelectorAll('circle')) {
      expect(Number(circle.getAttribute('cx'))).toBe(ANSWER_PIN_CENTER.x);
      expect(Number(circle.getAttribute('cy'))).toBe(ANSWER_PIN_CENTER.y);
    }
    expect([...answer.querySelectorAll('path')].some(path => path.getAttribute('d') === MAP_PIN_PATH)).toBe(false);
    expect(guess.nextElementSibling).toBe(answer);
    expect(ANSWER_PIN_HEIGHT).toBeGreaterThan(GUESS_PIN_HEIGHT);
    expect(ANSWER_PIN_HEIGHT).toBeGreaterThan(HIGHLIGHT_PIN_HEIGHT);
    for (const zoom of [1, 3, .25]) {
      board.zoom(zoom);
      for (const [pin, expectedHeight] of [[guess, GUESS_PIN_HEIGHT], [answer, ANSWER_PIN_HEIGHT]] as const) {
        const values = pin.getAttribute('transform')!.match(/-?[\d.]+(?:e[+-]?\d+)?/gi)!.map(Number);
        const [x, y, scale, tipX, tipY] = values;
        expect([x, y]).toEqual([point.x, point.y]);
        const anchor = pin === answer ? ANSWER_PIN_CENTER : MAP_PIN_TIP;
        expect([tipX, tipY]).toEqual([-anchor.x, -anchor.y]);
        expect(64 * scale * width / camera().width).toBeCloseTo(expectedHeight, 8);
      }
    }
  });
  it('returns to the streamer and target after exploring results when no chatter guessed', async () => {
    const { board, viewer } = await fixture();
    const host = { x: 14000, y: -22000 }, target = { x: 14600, y: -21500 };
    board.setPlayers([{ id: 'host', name: 'Streamer', guess: host }, { id: 'chat', name: 'No guess', guess: null }], target, () => {});
    const result = camera();
    expect(board.svg.querySelectorAll('[data-player]')).toHaveLength(1);
    expect(result.x + result.width / 2).toBeCloseTo((host.x + target.x) / 2);
    expect(result.y + result.height / 2).toBeCloseTo((host.y + target.y) / 2);
    board.zoom(4); board.home();
    expect(camera()).toEqual(result); aligned(viewer.viewport);
  });

  it('frames the chosen result pin with the answer and restores the complete field on Home', async () => {
    const { board, viewer } = await fixture();
    const answer = { x: 0, y: 0 }, near = { x: 460, y: 180 }, far = { x: 12000, y: 9000 };
    board.setPlayers([{ id: '1', name: 'Near', guess: near }, { id: '2', name: 'Far', guess: far },
      { id: '3', name: 'Absent', guess: null }], answer, () => {});
    const all = camera();
    board.focusPlayer('1');
    const close = camera(); expect(close.width).toBeLessThan(all.width);
    for (const p of [answer, near]) {
      expect(p.x).toBeGreaterThanOrEqual(close.x); expect(p.x).toBeLessThanOrEqual(close.x + close.width);
      expect(p.y).toBeGreaterThanOrEqual(close.y); expect(p.y).toBeLessThanOrEqual(close.y + close.height);
    }
    board.focusPlayer('3'); expect(camera()).toEqual(close);
    board.focusPlayer('2'); expect(camera().width).toBeGreaterThan(close.width); aligned(viewer.viewport);
    board.home(); expect(camera()).toEqual(all);
  });

  it('never zooms inward when zooming out of an all-guesses result near the world edges', async () => {
    const { board } = await fixture();
    board.setPlayers([{ id: 'first', name: 'First', guess: { x: -17920, y: -31744 } },
      { id: 'last', name: 'Last', guess: { x: 18432, y: 41984 } }], { x: 0, y: 0 }, () => {});
    const before = camera(); board.zoom(0.8);
    expect(camera().width).toBeGreaterThanOrEqual(before.width);
    expect(camera().height).toBeGreaterThanOrEqual(before.height);
  });

  it('frames every submitted pin and highlights the selected player without moving the camera', async () => {
    const { board, viewer } = await fixture(), highlighted = vi.fn();
    const players = [
      { id: '1', name: 'First', color: '#9146FF', guess: { x: -15000, y: -20000 } },
      { id: '2', name: 'Second', color: '#FF4500', guess: { x: 12000, y: 30000 } },
      { id: '3', name: 'No guess', guess: null },
    ];
    board.setPlayers(players, { x: 0, y: 0 }, highlighted); board.setLocked(true);
    const before = camera();
    for (const point of [players[0].guess!, players[1].guess!, { x: 0, y: 0 }]) {
      expect(point.x).toBeGreaterThanOrEqual(before.x); expect(point.x).toBeLessThanOrEqual(before.x + before.width);
      expect(point.y).toBeGreaterThanOrEqual(before.y); expect(point.y).toBeLessThanOrEqual(before.y + before.height);
    }
    const first = board.svg.querySelector<SVGGElement>('[data-player="1"]')!;
    const second = board.svg.querySelector<SVGGElement>('[data-player="2"]')!;
    expect(first.getAttribute('fill')).toBe('#9146FF'); expect(second.getAttribute('fill')).toBe('#FF4500');
    first.dispatchEvent(new Event('pointerenter'));
    expect(highlighted).toHaveBeenCalledWith('1');
    board.highlightPlayer('1'); expect(first.dataset.pinHeight).toBe(String(HIGHLIGHT_PIN_HEIGHT));
    expect(first.style.opacity).toBe('1'); expect(second.style.opacity).toBe('0.18');
    const solution = board.svg.querySelector('[data-pin-kind="answer"]')!;
    expect(solution.parentElement!.lastElementChild).toBe(solution);
    board.highlightPlayer('2'); expect(first.dataset.pinHeight).toBe(String(PLAYER_PIN_HEIGHT)); expect(second.dataset.pinHeight).toBe(String(HIGHLIGHT_PIN_HEIGHT));
    expect(first.style.opacity).toBe('0.18'); expect(second.style.opacity).toBe('1');
    expect(solution.parentElement!.lastElementChild).toBe(solution);
    board.highlightPlayer(''); expect(first.style.opacity).toBe('1'); expect(second.style.opacity).toBe('1');
    expect(camera()).toEqual(before); aligned(viewer.viewport);
    expect(board.svg.querySelectorAll('[data-player]')).toHaveLength(2);
  });
  it("translates map and marker labels without changing the camera or rebuilding markers", async () => {
    const { default: i18next } = await import('../src/i18n');
    const { initializeGuessrTranslations } = await import('../src/guessr/i18n');
    history.replaceState(null, '', '/guess/?lng=en');
    await initializeGuessrTranslations();
    i18next.addResourceBundle('de', 'translation', {}, true, true);
    i18next.addResourceBundle('de', 'guessr', {
      'World overview. Place your guess on this map.': 'Weltübersicht. Platziere deinen Tipp auf der Karte.',
      'Guess map. Arrow keys pan, plus and minus zoom, Home resets the view. Focus the map and press Space to place a pin at the centre.': translationsDe['Guess map. Arrow keys pan, plus and minus zoom, Home resets the view. Focus the map and press Space to place a pin at the centre.'],
      'Your guess': 'Dein Tipp', 'Actual location': 'Tatsächlicher Ort',
    }, true, true);
    const { mount, board, guess, viewer } = await fixture();
    board.setMarkers({ x: -500, y: 1000 }, { x: 700, y: 1500 });
    const before = camera(), circles = [...board.svg.querySelectorAll('circle')];
    const coordinates = circles.map(circle => [circle.getAttribute('cx'), circle.getAttribute('cy')]);
    const fit = vi.spyOn(viewer.viewport, 'fitBounds');
    try {
      await i18next.changeLanguage('de');
      expect(camera()).toEqual(before);
      expect([...board.svg.querySelectorAll('circle')]).toEqual(circles);
      expect(circles.map(circle => [circle.getAttribute('cx'), circle.getAttribute('cy')])).toEqual(coordinates);
      expect([...board.svg.querySelectorAll('title')].map(title => title.textContent)).toEqual(['Dein Tipp', 'Tatsächlicher Ort']);
      expect(board.svg.getAttribute('aria-label')).toBe('Weltübersicht. Platziere deinen Tipp auf der Karte.');
      expect(mount.getAttribute('aria-label')).toContain('Pfeiltasten');
      expect(fit).not.toHaveBeenCalled();
      expect(guess).not.toHaveBeenCalled();
    } finally {
      await i18next.changeLanguage('en');
    }
  });

  it("opens without empty side margins and does not refit when a pin is clicked or moved", async () => {
    const { mount, guess, viewer } = await fixture();
    expect(camera().width).toBe(bounds.width);
    expect(camera().height).toBe(bounds.width / 2);
    aligned(viewer.viewport);
    const original = camera(),
      fit = vi.spyOn(viewer.viewport, "fitBounds");
    click(mount, 300, 150);
    click(mount, 450, 250);
    expect(guess).toHaveBeenCalledTimes(2);
    expect(camera()).toEqual(original);
    expect(fit).not.toHaveBeenCalled();
    aligned(viewer.viewport);
  });

  it("synchronizes late panel resizing before the first click and preserves a chosen zoom", async () => {
    const { mount, viewer, board } = await fixture();
    expect(harness.options.autoResize).toBe(false);
    height = 650;
    observer([], {} as ResizeObserver);
    aligned(viewer.viewport);
    const beforeClick = camera();
    click(mount, 300, 250);
    expect(camera()).toEqual(beforeClick);
    aligned(viewer.viewport);
    board.zoom(4);
    const zoomed = camera();
    click(mount, 500, 350);
    expect(camera()).toEqual(zoomed);
    width = 520;
    observer([], {} as ResizeObserver);
    expect(camera().width).toBe(zoomed.width);
    aligned(viewer.viewport);
  });

  it("fits both markers after submission and resets to a filled map for the next round", async () => {
    const { board, viewer } = await fixture();
    const markers = [
      { x: -15000, y: -28000 },
      { x: 17000, y: 41000 },
    ];
    board.setMarkers(markers[0], markers[1]);
    aligned(viewer.viewport);
    for (const p of markers) {
      const frame = camera();
      expect((p.x - frame.x) / frame.width).toBeGreaterThan(0.1);
      expect((p.x - frame.x) / frame.width).toBeLessThan(0.9);
      expect((p.y - frame.y) / frame.height).toBeGreaterThan(0.1);
      expect((p.y - frame.y) / frame.height).toBeLessThan(0.9);
    }
    board.setMarkers(null); board.home();
    expect(camera().width).toBe(bounds.width);
    expect(camera().height).toBe(bounds.width / 2);
    aligned(viewer.viewport);
  });
});

it('recovers failed guess tiles in place without submitting a pin or resetting the camera', async () => {
  const { mount, board, viewer, guess } = await fixture();
  expect(harness.options).toMatchObject({ tileRetryMax: 1, tileRetryDelay: 500, timeout: 5000 });
  const tiledImage = { update: vi.fn() };
  const one = { exists: false }, two = { exists: false };
  const fail = (tile: typeof one, tries: number) =>
    viewer.raiseEvent('tile-load-failed', { tile, tiledImage, tries });
  board.zoom(3);
  board.setMarkers({ x: 1000, y: 2000 });
  const before = camera(), pin = board.svg.querySelector('[data-pin-kind="guess"]');
  expect(pin).not.toBeNull();
  fail(one, 1);
  expect(mount.querySelector('button')).toBeNull();
  fail(one, 2);
  fail(two, 2);
  expect(mount.querySelectorAll('button')).toHaveLength(1);
  const retry = mount.querySelector('button')!;
  retry.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
  retry.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }));
  expect(mount.setPointerCapture).not.toHaveBeenCalled();
  retry.click();
  expect(guess).not.toHaveBeenCalled();
  expect(one.exists && two.exists).toBe(true);
  expect(tiledImage.update).toHaveBeenCalledExactlyOnceWith(true);
  expect(viewer.forceRedraw).toHaveBeenCalledOnce();
  expect(camera()).toEqual(before);
  expect(board.svg.querySelector('[data-pin-kind="guess"]')).toBe(pin);
  expect(mount.querySelector('button')).toBeNull();
});

it('stops offering retries once a board has been replaced', async () => {
  const { mount, board, viewer } = await fixture();
  const failed = { tile: { exists: false }, tiledImage: { update: vi.fn() }, tries: 2 };
  viewer.raiseEvent('tile-drawn', {});
  viewer.raiseEvent('tile-load-failed', failed);
  const retry = mount.querySelector('button')!;
  board.destroy();
  viewer.raiseEvent('tile-load-failed', failed);
  expect(mount.querySelector('button')).toBeNull();
  retry.click();
  expect(failed.tiledImage.update).not.toHaveBeenCalled();
});

it('updates the draw list after an automatic retry has decoded, including on an idle board', async () => {
  const { mount, viewer } = await fixture();
  const tile = {}, tiledImage = { update: vi.fn() };
  let ready!: () => void;
  const promise = new Promise<void>(resolve => { ready = resolve; });
  viewer.raiseEvent('tile-load-failed', { tile, tiledImage, tries: 1 });
  viewer.raiseEvent('tile-loaded', { tile: {}, tiledImage, promise: Promise.resolve() });
  viewer.raiseEvent('tile-loaded', { tile, tiledImage, promise });
  await Promise.resolve();
  expect(tiledImage.update).not.toHaveBeenCalled();
  ready();
  await promise;
  expect(tiledImage.update).toHaveBeenCalledExactlyOnceWith(true);
  expect(mount.querySelector('button')).toBeNull();
});
