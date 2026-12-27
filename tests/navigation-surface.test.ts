import { afterEach, expect, it, vi } from 'vitest';
import { beginSceneTransfer, retireSprites, takeSprites } from '../src/telescope/settled-scenes';
import { SpriteRenderer } from '../src/telescope/sprite-batch';

afterEach(() => { vi.unstubAllGlobals(); });

function overlay() {
  let lost = false, failed = false, links = 0;
  const handlers = new Map<string, (event: Event) => void>();
  const canvas = {
    width: 1, height: 1, getContext: (): unknown => gl,
    addEventListener: (name: string, fn: (e: Event) => void) => handlers.set(name, fn),
    removeEventListener: (name: string) => handlers.delete(name),
  };
  const gl = {
    createProgram: () => ++links, createShader: () => ({}), getProgramParameter: () => true,
    shaderSource() {}, compileShader() {}, attachShader() {}, deleteShader() {}, linkProgram() {},
    useProgram() {}, getUniformLocation: (id: number, key: string) => key + id, enable() {}, blendFunc() {}, pixelStorei() {},
    createTexture: () => ({}), createBuffer: () => ({}), getParameter: () => 4096,
    bindTexture() {}, texStorage2D() {}, texParameteri() {}, bindBuffer() {}, bufferData() {}, texSubImage2D: vi.fn(),
    clear() {}, enableVertexAttribArray() {}, vertexAttribPointer() {}, vertexAttribDivisor() {},
    viewport: vi.fn(), uniform2f: vi.fn(), uniform4f: vi.fn(), uniformMatrix3fv() {}, drawArraysInstanced: vi.fn(),
    get drawingBufferWidth() { return failed ? 0 : canvas.width; },
    get drawingBufferHeight() { return canvas.height; },
    getError: () => 0, NO_ERROR: 0, isContextLost: () => lost,
    deleteProgram: vi.fn(), deleteTexture: vi.fn(), deleteBuffer: vi.fn(), getExtension() {},
  };
  vi.stubGlobal('document', { createElement: () => canvas });
  const ctx = {
    canvas: { width: 3840, height: 2082 }, save() {}, resetTransform() {}, restore() {}, drawImage: vi.fn(),
    getTransform: () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }),
  } as unknown as CanvasRenderingContext2D;
  const redraw = vi.fn(), renderer = new SpriteRenderer(redraw, true);
  renderer.projected = { x: 795, y: 187, width: 1344, height: 576 };
  const batch = { width: 8, height: 8, vertices: new Float32Array([10, 10, 8, 8, 0, 0, 8, 8]), atlas: [] };
  return {
    renderer, ctx, canvas, gl, redraw, copy: () => renderer.draw(ctx, batch),
    fail: () => { failed = true; },
    loss(value: boolean) {
      lost = value;
      const name = value ? 'webglcontextlost' : 'webglcontextrestored';
      handlers.get(name)!(new Event(name, { cancelable: true }));
    },
  };
}

it('keeps original sprite samples, snapshot offsets and uniforms across WebGL restoration and seed changes', () => {
  const f = overlay();
  expect(f.copy()).toBe(true);
  expect([f.canvas.width, f.canvas.height]).toEqual([1344, 576]);
  expect(f.gl.viewport).toHaveBeenCalledWith(-795, -1319, 3840, 2082);
  expect(f.gl.uniform2f).toHaveBeenCalledWith('viewportOrigin1', 795, -1319);
  expect(f.gl.uniform4f).toHaveBeenCalledWith('screen1', 3840, 2082, 1, 1);
  expect(f.ctx.drawImage).toHaveBeenCalledWith(f.canvas, 795, 187);
  f.loss(true);
  expect(f.copy()).toBe(false);
  f.loss(false);
  expect(f.redraw).toHaveBeenCalledTimes(2);
  expect(f.copy()).toBe(true);
  expect(f.gl.uniform2f).toHaveBeenLastCalledWith('viewportOrigin2', 795, -1319);
  const drawer = {}, finish = beginSceneTransfer(drawer);
  expect(retireSprites(drawer, f.renderer)).toBe(true);
  expect(f.gl.deleteTexture).toHaveBeenCalledOnce();
  expect(f.gl.deleteBuffer).toHaveBeenCalledOnce();
  expect(takeSprites({})).toBeUndefined();
  expect(takeSprites(drawer)).toBe(f.renderer);
  expect(takeSprites(drawer)).toBeUndefined();
  finish();
  expect(f.gl.deleteProgram).not.toHaveBeenCalled();
  expect(f.copy()).toBe(true);
  expect([f.canvas.width, f.canvas.height]).toEqual([3840, 2082]);
  expect(f.gl.uniform2f).toHaveBeenLastCalledWith('viewportOrigin2', 0, 0);
  expect(f.ctx.drawImage).toHaveBeenLastCalledWith(f.canvas, 0, 0);
  const cancel = beginSceneTransfer(drawer);
  expect(retireSprites(drawer, f.renderer)).toBe(true);
  cancel();
  expect(takeSprites(drawer)).toBeUndefined();
  expect(f.gl.deleteProgram).toHaveBeenCalledOnce();
});

it('declines an incomplete backing store or a visible edge outside the projected area', () => {
  const f = overlay();
  const data = { width: 258, height: 258 } as ImageData;
  expect(f.renderer.paintPatch(f.ctx, data, 795, 187, 'first')).toBe(true);
  expect(f.renderer.paintPatch(f.ctx, data, 794, 187)).toBe(false);
  expect(f.renderer.paintPatch(f.ctx, data, 795, 506)).toBe(false);
  expect(f.gl.texSubImage2D).toHaveBeenCalledOnce();
  f.fail();
  expect(f.copy()).toBe(false);
  expect(f.gl.drawArraysInstanced).toHaveBeenCalledOnce();
  expect(f.ctx.drawImage).not.toHaveBeenCalled();
  f.renderer.destroy();
});
