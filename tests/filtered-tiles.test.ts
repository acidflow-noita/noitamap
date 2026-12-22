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
  expect(gl.texImage2D).toHaveBeenCalledTimes(3); // Two tiles and one axis table.
  expect(gl.drawArrays).toHaveBeenCalledTimes(2);
  expect(gl.uniform4f.mock.calls.map(call => call.slice(1))).toEqual([[3,20,76,92], [74,20,146,92]]);
  tiles.retire(viewer);
  const next = FilteredTiles.acquire(viewer, 400, 240, true)!;
  expect(next).toBe(tiles);
  next.begin();
  next.add(b, 27, 20, 72, 72, 128, 128);
  next.finish();
  expect(gl.texImage2D).toHaveBeenCalledTimes(4);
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
