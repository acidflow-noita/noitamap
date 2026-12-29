import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { createTerrainViewportCompositor, terrainViewportStrips, type TerrainViewportPlan } from '../src/telescope/terrain-viewport-compositor';
import { createGPUViewportCompositor } from '../src/telescope/gpu-viewport-compositor';
import { spillRects, TerrainPageUploads, terrainSpill } from '../src/telescope/terrain-spill';
import { previewPages } from '../src/liquids/simulation/pages';
import { WORLD_HEIGHT, WORLD_TOP, type TerrainOwnership, type VerticalPlane } from '../src/telescope/terrain-policy';
import type { StaticTerrainMask } from '../src/telescope/static-terrain-mask';

const surfaces: any[] = [];
beforeEach(() => {
  surfaces.length = 0;
  vi.stubGlobal('document', { createElement: () => {
    const canvas = createCanvas(1, 1), context = canvas.getContext('2d');
    vi.spyOn(context, 'getImageData');
    surfaces.push(canvas);
    return canvas;
  } });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const owner = (enabled = true): TerrainOwnership => ({
  width: 70, owners: new Int16Array(70 * 48).fill(enabled ? 0 : -1), names: ['dynamic'], at: () => enabled ? 0 : -1,
});
const plan = (x: number, y: number, pixelWidth: number, pixelHeight: number, scale = 1): TerrainViewportPlan =>
  ({ x, y, pixelWidth, pixelHeight, scale, width: pixelWidth * scale, height: pixelHeight * scale });
const read = (canvas: any, x: number, y: number) => [...canvas.getContext('2d').getImageData(x, y, 1, 1).data];

function resources() {
  let plane: VerticalPlane = 0;
  const render = vi.fn((view: any) => {
    const canvas = createCanvas(view.width, view.height), ctx = canvas.getContext('2d');
    const pixels = ctx.createImageData(view.width, view.height);
    // Evaluate the shipped renderer's camera conversion independently of the
    // compositor. Green encodes the horizontal PW; red encodes its plane.
    const x0 = view.camX - view.width / (2 * view.camZ) - 17920 + view.pw * 35840;
    const y0 = view.camY - view.height / (2 * view.camZ) - 7168 + view.pwVertical * WORLD_HEIGHT;
    for (let y = 0; y < view.height; y++) for (let x = 0; x < view.width; x++) {
      const wx = Math.floor(x0 + (x + .5) / view.camZ), wy = Math.floor(y0 + (y + .5) / view.camZ);
      const offset = (y * view.width + x) * 4, pw = Math.floor((wx + 17920) / 35840);
      pixels.data.set([128 + plane * 64, 100 + pw * 60, ((wy % 251) + 251) % 251, 255], offset);
    }
    ctx.putImageData(pixels, 0, 0);
    return canvas;
  });
  return { setPlane: vi.fn((value: VerticalPlane) => { plane = value; }), render };
}

describe('atomic terrain viewport compositor', () => {
  it('reuses only checked material pages until their texture range is overwritten', () => {
    const texSubImage2D = vi.fn(), getError = vi.fn(() => 0);
    const gl = { activeTexture: vi.fn(), bindTexture: vi.fn(), texSubImage2D, getError, NO_ERROR: 0 } as unknown as WebGL2RenderingContext;
    const cache = new TerrainPageUploads({} as WebGLTexture);
    const a = new Uint16Array(7 * 2048), b = a.slice(), large = new Uint16Array(259 * 2048);
    expect([a, b, a].map(p => cache.upload(gl, p))).toEqual([2, 9, 2]);
    expect(getError).toHaveBeenCalledTimes(2);
    getError.mockReturnValueOnce(1285);
    expect(cache.upload(gl, large)).toBe(0);
    expect(cache.upload(gl, a)).toBe(2);
    expect(cache.upload(gl, large)).toBe(2);
    expect(cache.upload(gl, b)).toBe(2);
    expect(texSubImage2D.mock.calls.map(args => args[3])).toEqual([2, 9, 2, 2, 2, 2]);
  });

  it('limits spill draws to verified static air, ignoring RGB planes, terrain edits and distant views', () => {
    const bounds = { x: -512, y: 2544, width: 512, height: 48 };
    const at = (x: number, y: number) => (y - bounds.y) * bounds.width + x - bounds.x;
    const wet = [at(-122, 2556), at(-132, 2561), at(-130, 2563)];
    const edits = Uint32Array.from([...wet, at(-481, 2566)], p => (13 << 22) | p);
    const glow = Uint32Array.of(at(-10, 2574), 0x0400ff, wet[1], 0x0400ff);
    expect(terrainSpill(bounds, previewPages(bounds, edits, glow)!)).toBeUndefined();
    const spill = terrainSpill(bounds, previewPages(bounds, edits, glow, Uint8Array.of(1, 1, 1, 0))!)!;
    expect(spill.areas).toEqual([
      { x: -122, y: 2556, width: 1, height: 1 },
      { x: -132, y: 2561, width: 3, height: 3 },
    ]);
    const view = { x: -131.5, y: 2560, width: 20, height: 20, scale: .5 };
    expect(spillRects(spill, view)).toEqual([{ x: 0, y: 1, width: 6, height: 8 }]);
    expect(spillRects(spill, { ...view, x: view.x + 35840 })).toEqual([]);
    expect(spillRects(spill, { ...view, scale: 2.001 })).toEqual([{ x: 0, y: 0, width: 3, height: 3 }]);
  });

  it('renders all nine regions in at most three GPU draws without reading pixels back', () => {
    const masks = vi.fn(() => []);
    const compositor = createTerrainViewportCompositor({ owners: [owner(), owner(), owner()], get masks() { return masks(); }, center: 35 });
    expect(masks).not.toHaveBeenCalled();
    expect(surfaces).toHaveLength(0);
    const renderer = resources();
    const result = compositor.render(renderer, plan(-53760, WORLD_TOP - WORLD_HEIGHT, 210, 144, 512));
    expect(masks).toHaveBeenCalledOnce();
    expect(renderer.render).toHaveBeenCalledTimes(3);
    expect(renderer.setPlane.mock.calls.map(call => call[0])).toEqual([-1, 0, 1]);
    for (const canvas of surfaces) expect(canvas.getContext('2d').getImageData).not.toHaveBeenCalled();
    for (let row = 0; row < 3; row++) for (let column = 0; column < 3; column++) {
      const pixel = read(result, 35 + column * 70, 24 + row * 48);
      expect(pixel[0]).toBe(64 + row * 64);
      expect(pixel[1]).toBe(40 + column * 60);
      expect(pixel[3]).toBe(255);
    }
    compositor.dispose();
    // Native Skia normalizes a zero-sized canvas to its default empty size.
    const empty = createCanvas(0, 0);
    expect(surfaces.every(canvas => canvas.width === empty.width && canvas.height === empty.height)).toBe(true);
  });

  it.each(['page', 'worker'])('preserves ownership and material/force-air holes on the %s', realm => {
    if (realm === 'worker') {
      vi.stubGlobal('document', undefined);
      vi.stubGlobal('window', undefined);
      vi.stubGlobal('OffscreenCanvas', class {
        constructor(width: number, height: number) { return createCanvas(width, height); }
      });
    }
    const owners = [owner(), owner(), owner()];
    owners[1].owners[34] = -1;
    const mask: StaticTerrainMask = { x: 2, y: WORLD_TOP + 2, width: 4, height: 2,
      bits: new Uint8Array([1]), airBits: new Uint8Array([2]) };
    const compositor = createTerrainViewportCompositor({ owners, masks: [mask], center: 35 });
    const renderer = resources(), result = compositor.render(renderer, plan(-520, WORLD_TOP, 1040, 8));
    expect(renderer.render).toHaveBeenCalledOnce();
    expect(read(result, 2, 2)[3]).toBe(255);
    expect(read(result, 10, 2)[3]).toBe(0);
    expect(read(result, 519, 2)[3]).toBe(0);
    expect(read(result, 520, 2)[3]).toBe(255);
    expect(read(result, 522, 2)[3]).toBe(0);
    expect(read(result, 523, 2)[3]).toBe(0);
    expect(read(result, 524, 2)[3]).toBe(255);
    expect(read(result, 522, 3)[3]).toBe(255);
    compositor.dispose();
  });

  it.each([.2, .5, .8])('assigns a fractional boundary to the plane containing each pixel center (phase=%s)', phase => {
    const boundary = WORLD_TOP + WORLD_HEIGHT;
    const view = plan(0, boundary - 2 - phase, 2, 6);
    const strips = terrainViewportStrips(view, 35);
    const compositor = createTerrainViewportCompositor({ owners: [owner(), owner(), owner()], masks: [], center: 35 });
    const result = compositor.render(resources(), view);
    expect(strips).toHaveLength(2);
    expect(strips[0].view.height).toBe(strips[1].offsetY);
    for (let y = 0; y < view.pixelHeight; y++) {
      const expectedPlane = view.y + y + .5 >= boundary ? 1 : 0;
      expect(read(result, 0, y)[0]).toBe(128 + expectedPlane * 64);
      expect(read(result, 0, y)[3]).toBe(255);
    }
    compositor.dispose();
  });

  it('keeps a sub-world-pixel viewport visible across an ownership boundary at high zoom', () => {
    const owners = [owner(false), owner(false), owner(false)];
    owners[1].owners[35] = 0;
    const compositor = createTerrainViewportCompositor({ owners, masks: [], center: 35 });
    const renderer = resources(), result = compositor.render(renderer, plan(-.1, WORLD_TOP + .1, 1, 1, .25));
    expect(renderer.render).toHaveBeenCalledOnce();
    expect(read(result, 0, 0)[3]).toBeGreaterThan(0);
    compositor.dispose();
  });

  it('never exposes a partially finished plane batch when a later GPU draw fails', () => {
    const compositor = createTerrainViewportCompositor({ owners: [owner(), owner(), owner()], masks: [], center: 35 });
    const renderer = resources();
    renderer.render.mockImplementationOnce(() => createCanvas(1, 48));
    renderer.render.mockImplementationOnce(() => { throw new Error('GPU lost'); });
    const publish = vi.fn();
    expect(() => publish(compositor.render(renderer, plan(0, WORLD_TOP - WORLD_HEIGHT, 1, 144, 512)))).toThrow('GPU lost');
    expect(publish).not.toHaveBeenCalled();
    expect(renderer.render).toHaveBeenCalledTimes(2);
    compositor.dispose();
  });

  it('does not draw or leave previous pixels in completely unowned regions', () => {
    const owners = [owner(false), owner(false), owner(false)];
    owners[1].owners[35] = 0;
    const compositor = createTerrainViewportCompositor({ owners, masks: [], center: 35 });
    const renderer = resources();
    const first = compositor.render(renderer, plan(0, WORLD_TOP, 4, 4));
    expect(read(first, 0, 0)[3]).toBe(255);
    const second = compositor.render(renderer, plan(512, WORLD_TOP, 4, 4));
    expect(renderer.render).toHaveBeenCalledOnce();
    expect(read(second, 0, 0)[3]).toBe(0);
    compositor.dispose();
  });

  it.each([0, -1, Infinity, NaN])('rejects invalid pixel scale %s before allocating or shading', scale => {
    const compositor = createTerrainViewportCompositor({ owners: [owner(), owner(), owner()], masks: [], center: 35 });
    const renderer = resources();
    expect(() => compositor.render(renderer, plan(0, 0, 4, 4, scale))).toThrow('Invalid terrain viewport');
    expect(renderer.render).not.toHaveBeenCalled();
    compositor.dispose();
  });
});

it.each(['exact', 'incomplete', 'unpreserved', 'resize', 'drawing buffer', 'not mounted', 'new camera',
  'intervening render', 'intervening present', 'other browser', 'initially mounted', 'other plan', 'lost'])(
  'keeps only a preserved, unmodified first Firefox presentation when %s', async reason => {
    const canvas = { width: 1, height: 1, isConnected: reason === 'initially mounted' };
    const view = plan(0, 0, 3, 1);
    const shaded = new Uint8Array([0, 0, 0, 0, 23, 101, 42, 128, 220, 194, 2, 255]);
    const pixels = new Uint8Array(shaded.length);
    const gl = {
      MAX_TEXTURE_SIZE: 1, TEXTURE0: 2, TEXTURE_2D: 3,
      DRAW_FRAMEBUFFER: 4, READ_FRAMEBUFFER_BINDING: 6, DRAW_FRAMEBUFFER_BINDING: 7,
      COLOR_ATTACHMENT0: 8, NEAREST: 9, FRAMEBUFFER_COMPLETE: 10, drawingBufferWidth: 3, drawingBufferHeight: 1,
      getParameter: (key: number) => key === 1 ? 4096 : null,
      getContextAttributes: () => ({ preserveDrawingBuffer: reason !== 'unpreserved' }),
      isContextLost: () => reason === 'lost' && canvas.isConnected,
      createTexture: vi.fn(() => ({})), createFramebuffer: vi.fn(() => ({})),
      bindFramebuffer() {}, framebufferTexture2D() {}, copyTexSubImage2D() {},
      checkFramebufferStatus: vi.fn(() => reason === 'incomplete' ? 0 : 10),
      drawArrays: vi.fn(() => pixels.set(shaded)),
      activeTexture() {}, bindTexture() {}, texParameteri() {}, texImage2D() {}, clearBufferfv() {},
      getUniformLocation() {}, uniform1i() {}, uniform2i() {}, uniform2f() {}, uniform1f() {},
      viewport() {}, useProgram() {}, deleteFramebuffer() {}, deleteTexture() {},
    };
    const gpu = await createGPUViewportCompositor({ canvas, gl }, { owners: [], masks: [], center: 35 },
      view, new AbortController().signal, { data: new Uint32Array(4), columns: 1, rows: 1, left: 0, top: 0 },
      { program: {} as WebGLProgram });
    const input = { setPlane() {}, render: vi.fn(() => canvas) };
    vi.stubGlobal('navigator', { userAgent: reason === 'other browser' ? 'WebKit' : 'Windows Firefox/162' });
    try {
      gpu.present(input, view);
      if (reason === 'intervening render') gpu.render(input, { ...view, x: 5000 });
      if (reason === 'intervening present') gpu.present(input, { ...view, x: 5000 });
      if (reason === 'resize') canvas.width++;
      if (reason === 'drawing buffer') gl.drawingBufferHeight++;
      canvas.isConnected = reason !== 'not mounted';
      const next = reason === 'new camera' ? { ...view, x: 5000 } : reason === 'other plan' ? { ...view } : view;
      gl.drawArrays.mockClear();
      if (reason !== 'exact') pixels.fill(0);
      if (reason === 'lost') {
        expect(() => gpu.present(input, next)).toThrow('Terrain GPU context lost');
        expect(gl.drawArrays).not.toHaveBeenCalled();
        return;
      }
      expect(gpu.present(input, next)).toBe(canvas);
      expect(pixels).toEqual(shaded);
      expect(gl.drawArrays).toHaveBeenCalledTimes(reason === 'exact' ? 0 : 1);
      if (reason === 'exact') {
        gpu.present(input, view);
        expect(gl.drawArrays).toHaveBeenCalledOnce();
      }
    } finally { vi.unstubAllGlobals(); gpu.dispose(); }
  });
