// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { FilteredAxis, FilteredTiles } from '../src/telescope/filtered-tiles';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(w: number, h: number) { return createCanvas(w, h); }
  });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([false, true])('reads the original tile phase with a clipped axis (vertical=%s)', vertical => {
  const axis = new FilteredAxis(vertical, 120);
  const table = { bytes: new Uint8Array(2048), count: 0 };
  const offset = axis.project(table, -10, 160, 80, false);
  expect(axis.project(table, -10, 160, 80, false)).toBe(offset);
  expect(table.count).toBe(120);
  for (let i = 0; i < 120; i++) {
    expect([...table.bytes.slice(i * 4, i * 4 + 4)]).toEqual([5 + (i >> 1), 0, 0, 255]);
  }
  axis.reset();
  expect(axis.project(table, -10, 160, 80, false)).toBe(120);
  expect(() => axis.project({ bytes: new Uint8Array(1), count: 0 }, 2, 15, 30, true)).toThrow(/budget/);
});

it('extends the nearest source texel on a partial boundary without wrapping to the far side', () => {
  const axis = new FilteredAxis(true, 1200);
  const table = { bytes: new Uint8Array(4096), count: 0 };
  axis.project(table, 589.887970689895, 342.06290539899237, 516, true);
  expect([...table.bytes.slice(0, 3)]).toEqual([0, 0, 0]);
  expect([...table.bytes.slice((table.count - 1) * 4, (table.count - 1) * 4 + 3)]).toEqual([3, 2, 0]);
});

function context() {
  const gl = {
    createProgram: vi.fn(() => ({})), createShader: vi.fn(() => ({})), shaderSource: vi.fn(), getExtension: vi.fn(),
    compileShader: vi.fn(), attachShader: vi.fn(), deleteShader: vi.fn(), linkProgram: vi.fn(),
    useProgram: vi.fn(), getProgramParameter: () => true, getUniformLocation: vi.fn(),
    createTexture: vi.fn(() => ({})), bindTexture: vi.fn(), enable: vi.fn(), disable: vi.fn(),
    blendFunc: vi.fn(), texParameteri: vi.fn(), texImage2D: vi.fn(), activeTexture: vi.fn(),
    texStorage2D: vi.fn(), texSubImage2D: vi.fn(),
    uniform2f: vi.fn(), uniform1i: vi.fn(), uniform2i: vi.fn(), uniform4f: vi.fn(),
    clear: vi.fn(), drawArrays: vi.fn(), deleteTexture: vi.fn(), deleteProgram: vi.fn(),
    getError: vi.fn(() => 0), NO_ERROR: 0,
    drawingBufferWidth: 400, drawingBufferHeight: 240, isContextLost: vi.fn(() => false),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as any);
  return gl;
}

it('keeps the visible tile order, uploads each texture once and never replays a previous camera', () => {
  const gl = context(), viewer = {};
  const tiles = FilteredTiles.acquire(viewer, 400, 240, false)!;
  const a = document.createElement('canvas'), b = document.createElement('canvas');
  a.width = a.height = b.width = b.height = 128;
  tiles.begin();
  tiles.add(a, 3.2, 20, 72, 72, 128, 128);
  tiles.add(b, 74, 20, 72, 72, 128, 128);
  tiles.add(b, 400, 20, 72, 72, 128, 128);
  tiles.finish();
  expect(gl.texImage2D).toHaveBeenCalledTimes(2);
  expect(gl.texStorage2D).toHaveBeenCalledOnce();
  expect(gl.texSubImage2D).toHaveBeenCalledOnce();
  expect(gl.drawArrays).toHaveBeenCalledTimes(2);
  expect(gl.uniform4f.mock.calls.map(call => call.slice(1))).toEqual([[3,20,76,92], [74,20,146,92]]);
  tiles.retire(viewer);
  const next = FilteredTiles.acquire(viewer, 400, 240, true)!;
  expect(next).toBe(tiles);
  next.begin();
  next.add(b, 27, 20, 72, 72, 128, 128);
  next.finish();
  expect(gl.texImage2D).toHaveBeenCalledTimes(2);
  expect(gl.texStorage2D).toHaveBeenCalledOnce();
  expect(gl.texSubImage2D).toHaveBeenCalledTimes(2);
  expect(gl.drawArrays).toHaveBeenCalledTimes(3);
  expect(gl.uniform4f.mock.calls.at(-1)?.slice(1)).toEqual([27,20,99,92]);
  next.retire(viewer);
  vi.advanceTimersByTime(3000);
  expect(gl.deleteTexture).toHaveBeenCalledTimes(3);
  expect(gl.deleteProgram).toHaveBeenCalledOnce();
  expect(FilteredTiles.acquire(viewer, 400, 240, true)).toBeUndefined();
});

it('declines invalid input, oversize frames and lost contexts without evicting queued tiles', () => {
  const gl = context(), viewer = {};
  expect(FilteredTiles.acquire(viewer, 400, 240, true)).toBeUndefined();
  const tiles = FilteredTiles.acquire(viewer, 400, 240, false)!;
  const a = document.createElement('canvas');
  a.width = a.height = 512;
  tiles.begin();
  expect(() => tiles.add(a, 0, 0, 300, 300, 512, 511)).toThrow(/region/);
  tiles.add(a, 0, 0, 300, 300, 512, 512);
  const second = a.cloneNode() as HTMLCanvasElement;
  expect(() => tiles.add(second, 299, 0, 300, 300, 512, 512)).toThrow(/budget/);
  expect(gl.deleteTexture).not.toHaveBeenCalled();
  tiles.begin();
  tiles.add(second, 0, 0, 300, 300, 512, 512);
  expect(gl.deleteTexture).toHaveBeenCalledOnce();
  gl.getError.mockReturnValueOnce(0x0505);
  expect(() => tiles.finish()).toThrow(/upload/);
  expect(gl.drawArrays).not.toHaveBeenCalled();
  gl.isContextLost.mockReturnValue(true);
  expect(() => tiles.finish()).toThrow(/lost/);
  tiles.retire(viewer);
  expect(FilteredTiles.acquire(viewer, 400, 240, true)).toBeUndefined();
});

function projectedTiles() {
  const viewer = {}, gl = Object.assign(context(), { viewport: vi.fn() });
  const tiles = FilteredTiles.acquire(viewer, 400, 240, false)!;
  const { canvas } = tiles, image = document.createElement('canvas');
  image.width = image.height = 128;
  canvas.style.cssText = 'position:absolute;width:100%;height:100%;pointer-events:none';
  let broken = false;
  Object.defineProperties(gl, {
    drawingBufferWidth: { get: () => broken ? 0 : canvas.width },
    drawingBufferHeight: { get: () => canvas.height },
  });
  function paint(x: number, y: number, fit = true, w = 70.2, h = 60.5) {
    tiles.begin();
    tiles.add(image, x, y, w, h, image.width, image.height);
    tiles.finish(fit);
  }
  return { viewer, gl, tiles, canvas, paint, fail: () => { broken = true; } };
}

it('projects the complete fractional tile and keeps its original device samples and snapshot location', () => {
  const { gl, tiles, canvas, paint } = projectedTiles();
  paint(293.2, 120.25);
  expect([canvas.width, canvas.height]).toEqual([128, 64]);
  expect(canvas.style.transform).toBe('translate(264px,118px)');
  expect(gl.viewport).toHaveBeenCalledWith(-264, -58, 400, 240);
  expect(gl.uniform4f.mock.calls[0].slice(1)).toEqual([293, 120, 364, 181]);
  // The first column reads table entry zero. The first row follows 71 columns.
  const [col, row] = gl.uniform2i.mock.calls[0].slice(1);
  expect(293 - 264 + col).toBe(0);
  expect(120 + 58 + row).toBe(71);
  const output = { drawImage: vi.fn() };
  tiles.snapshot(output as any);
  expect(output.drawImage).toHaveBeenCalledWith(canvas, 264, 118);
  // The next camera reaches beyond the previous backing store.
  paint(372.25, 217.5);
  expect([canvas.width, canvas.height]).toEqual([64, 64]);
  expect(gl.viewport).toHaveBeenLastCalledWith(-336, 0, 400, 240);
  expect(gl.drawArrays).toHaveBeenCalledTimes(2);
  tiles.snapshot(output as any);
  expect(output.drawImage).toHaveBeenLastCalledWith(canvas, 336, 176);
});

it('restores full-size projection for large coverage, empty frames and non-unit density', () => {
  const { canvas, tiles, paint, gl } = projectedTiles();
  const style = canvas.style.cssText;
  for (const reason of ['coverage', 'empty', 'density']) {
    paint(-47, -20);
    expect(canvas.width).toBe(64);
    if (reason === 'empty') { tiles.begin(); tiles.finish(true); }
    else if (reason === 'coverage') paint(-10, -10, true, 420, 260);
    else paint(10, 10, false);
    expect([canvas.width, canvas.height, canvas.style.cssText]).toEqual([400, 240, style]);
    expect(gl.viewport.mock.calls.at(-1)?.slice(1)).toEqual([0, 400, 240]);
  }
});

it('retains textures across a same-size owner change and falls back on a failed resize', () => {
  const { canvas, tiles, viewer, paint, gl, fail } = projectedTiles();
  paint(293.2, 120.25);
  tiles.retire(viewer);
  expect(canvas.style.transform).toBe('');
  expect(FilteredTiles.acquire(viewer, 400, 240, true)).toBe(tiles);
  canvas.style.opacity = '0.9';
  paint(293.2, 120.25);
  expect(canvas.style.transform).toBe('translate(264px,118px)');
  expect(gl.texImage2D).toHaveBeenCalledOnce();
  expect(gl.texSubImage2D).toHaveBeenCalledTimes(2);
  paint(20, 20, false);
  expect(canvas.style.opacity).toBe('0.9');
  fail();
  expect(() => paint(20, 20)).toThrow(/resize/);
  expect(gl.drawArrays).toHaveBeenCalledTimes(3);
});

it('resolves the direction of a sky sample tie and records the partial row without changing capture samples', () => {
  const axis = new FilteredAxis(false, 8);
  const strip = new Uint8ClampedArray(2 * 5 * 4);
  for (let i = 0; i < 10; i++) strip[i * 4 + 3] = 255;
  // Red alone could be (1 + 15/16) or (2 + 1/16). The green
  // ramp identifies the first interval. The next edge is one tick ahead.
  for (const i of [1, 6]) { strip[i * 4] = 15; strip[i * 4 + 1] = 225; }
  strip[4] = 0; // The partial row moves forward even at a resolved red-ramp tie.
  strip[8] = 15;
  vi.spyOn((axis as any).target, 'getImageData').mockImplementation((...args: unknown[]) =>
    ({ data: args[3] === 2 ? strip : strip.subarray(20) }));
  const table = { bytes: new Uint8Array(128), count: 0 };
  expect(axis.project(table, .25, 4, 8, true, true)).toBe(0);
  expect([...table.bytes.slice(4, 12)]).toEqual([1, 0, 47, 255, 4, 0, 32, 255]);
  expect(axis.project(table, .25, 4, 8, true)).toBe(5);
  expect([...table.bytes.slice(24, 32)]).toEqual([2, 0, 1, 255, 4, 0, 0, 255]);
});

function skyFixture() {
  const gl = Object.assign(context(), {
    ONE: 1, ONE_MINUS_SRC_ALPHA: 771, FRAMEBUFFER_COMPLETE: 36053, FRAMEBUFFER: 36160,
    createFramebuffer: vi.fn(() => ({})), bindFramebuffer: vi.fn(), framebufferTexture2D: vi.fn(),
    checkFramebufferStatus: vi.fn(() => 36053), deleteFramebuffer: vi.fn(), viewport: vi.fn(),
    copyTexSubImage2D: vi.fn(), uniform4i: vi.fn(), scissor: vi.fn(),
  });
  const viewer = {}, tiles = FilteredTiles.acquire(viewer, 400, 240, false)!;
  const image = document.createElement('canvas');
  image.width = image.height = 128;
  const capture = () => tiles.add(image, 0, 0, 400, 240, 128, 128);
  const detail = (x: number) => tiles.add(image, x, 10.4, 75.3, 60.1, 128, 128, true);
  return { gl, viewer, tiles, capture, detail };
}

it('composes overlapping sky tiles in order and adds their clipped area once, then clears all sky state', () => {
  const { gl, viewer, tiles, capture, detail } = skyFixture();
  tiles.begin(); capture(); detail(-9.5); detail(65.25);
  expect(tiles.completeSky({ x: -10, y: 10, width: 150, height: 61 })).toBe(true);
  tiles.finish();
  expect(gl.drawArrays).toHaveBeenCalledTimes(4);
  expect(gl.uniform4f.mock.calls.map(c => c.slice(1))).toEqual([
    [0, 0, 400, 240], [-10, 10, 66, 71], [65, 10, 141, 71], [0, 10, 140, 71],
  ]);
  expect(gl.copyTexSubImage2D.mock.calls.map(c => c.slice(-4))).toEqual([[0, 3, 66, 61], [65, 3, 75, 61]]);
  expect(gl.scissor).toHaveBeenCalledWith(0, 3, 140, 61);
  expect(gl.blendFunc.mock.calls).toEqual([[1, 771], [1, 1], [1, 771]]);
  expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(gl.FRAMEBUFFER, null);
  expect(gl.viewport).toHaveBeenLastCalledWith(-0, 0, 400, 240);
  tiles.begin(); capture();
  expect(tiles.completeSky()).toBe(false);
  tiles.finish();
  expect(gl.drawArrays).toHaveBeenCalledTimes(5);
  expect(gl.copyTexSubImage2D).toHaveBeenCalledTimes(2);
  // A smaller sky crop reuses storage, but only the new clip is added.
  tiles.begin(); capture(); detail(0);
  tiles.completeSky({ x: 5, y: 12, width: 60, height: 30 });
  tiles.finish();
  expect(gl.checkFramebufferStatus).toHaveBeenCalledOnce();
  expect(gl.scissor).toHaveBeenLastCalledWith(0, 34, 60, 30);
  expect(gl.uniform4f.mock.calls.at(-1)?.slice(1)).toEqual([5, 12, 65, 42]);
  tiles.retire(viewer);
  expect(gl.deleteFramebuffer).toHaveBeenCalledOnce();
  expect(gl.deleteTexture).toHaveBeenCalledTimes(2);
  expect(FilteredTiles.acquire(viewer, 400, 240, true)).toBe(tiles);
});

it('rounds a half-step below an integral far edge towards the full pixel', () => {
  const { gl, tiles, capture, detail } = skyFixture();
  tiles.begin(); capture(); detail(100 - 1 / 512 - 75.3);
  tiles.completeSky({ x: 0, y: 0, width: 200, height: 120 });
  tiles.finish();
  expect(gl.uniform4i.mock.calls.at(-1)?.[3]).toBe(-1);
  tiles.begin(); capture(); detail(100 - 1 / 256 - 75.3);
  tiles.completeSky({ x: 0, y: 0, width: 200, height: 120 });
  tiles.finish();
  expect(gl.uniform4i.mock.calls.at(-1)?.[3]).toBe(99);
  tiles.destroy();
});

it('rejects reordered or incomplete sky, non-integer clips and failed allocation before presenting a sky', () => {
  const { gl, tiles, capture, detail } = skyFixture();
  tiles.begin(); capture(); detail(10);
  expect(capture).toThrow(/after additive sky/);
  expect(() => tiles.completeSky({ x: 1.25, y: 0, width: 30, height: 40 })).toThrow(/integer sky/);
  expect(() => tiles.finish()).toThrow(/Incomplete sky/);
  tiles.begin(); capture(); detail(10);
  tiles.completeSky({ x: 0, y: 0, width: 100, height: 80 });
  gl.checkFramebufferStatus.mockReturnValue(0);
  expect(() => tiles.finish()).toThrow(/sky surface/);
  expect(gl.blendFunc).not.toHaveBeenCalledWith(1, 1);
  tiles.destroy();
  expect(gl.deleteFramebuffer).toHaveBeenCalledOnce();
});

it('checks the full sky request before redirecting a tile and retries the next view', () => {
  const gl = context();
  gl.drawingBufferWidth = 3840;
  gl.drawingBufferHeight = 2082;
  const tiles = FilteredTiles.acquire({}, 3840, 2082, false)!;
  tiles.begin();
  const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Linux Firefox/150.0');
  expect(tiles.canFitSky(14)).toBe(false);
  ua.mockReturnValue('Windows Firefox/150.0');
  expect(tiles.canFitSky(0)).toBe(false);
  expect(tiles.canFitSky(90)).toBe(false);
  expect(tiles.canFitSky(45)).toBe(false); // One unshared horizontal and vertical axis per tile.
  expect(tiles.canFitSky(14)).toBe(true);
  const tile = document.createElement('canvas');
  tile.width = tile.height = 128;
  for (let i = 0; i < 49; i++) tiles.add(tile, i * 16, 20, 72, 72, 128, 128);
  expect(tiles.canFitSky(14)).toBe(true);
  expect(tiles.canFitSky(41)).toBe(false); // At most 89 uploads with both aligned buffers.
  expect(tiles.completeSky()).toBe(false);
  tiles.begin();
  expect(tiles.canFitSky(14)).toBe(true);
  tiles.destroy();
});

it('releases old sky buffers before refusing a new set of visible captures', () => {
  const { gl, tiles, capture, detail } = skyFixture();
  tiles.begin(); capture(); detail(30);
  tiles.completeSky({ x: 0, y: 0, width: 400, height: 240 });
  tiles.finish();
  const image = (width: number) => {
    const tile = document.createElement('canvas');
    tile.width = width; tile.height = 512;
    tiles.add(tile, 0, 0, 400, 240, width, 512);
  };
  tiles.begin();
  image(512); image(300); // 415,744 texels fit only without the previous sky.
  expect(gl.deleteFramebuffer).toHaveBeenCalledOnce();
  expect(tiles.completeSky()).toBe(false);
  tiles.finish();
  tiles.destroy();
});

it('keeps both sky buffers inside the existing cache limit and retires only seed-specific textures', () => {
  const { gl, viewer, tiles, capture } = skyFixture();
  const large = document.createElement('canvas');
  large.width = large.height = 512;
  tiles.begin(); capture();
  tiles.add(large, 0, 0, 400, 240, 512, 512, true);
  tiles.completeSky({ x: 0, y: 0, width: 400, height: 240 });
  expect(() => tiles.finish()).toThrow(/texture budget/);
  expect(gl.createFramebuffer).not.toHaveBeenCalled();
  tiles.retire(viewer);
  expect(gl.deleteTexture).toHaveBeenCalledOnce();
  expect(FilteredTiles.acquire(viewer, 400, 240, true)).toBe(tiles);
  tiles.begin(); capture(); tiles.finish();
  expect(gl.createTexture).toHaveBeenCalledTimes(3); // Axes, capture and detail.
  tiles.destroy();
});
