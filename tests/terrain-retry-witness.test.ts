import { describe, expect, it, vi } from 'vitest';
import { checkTerrainArithmetic } from '../src/telescope/terrain-retry-witness';

function fixture() {
  const state = { bad: -1, error: 0, lost: false };
  const calls = {
    createFramebuffer: () => ({}), createRenderbuffer: () => ({}), createTexture: () => ({}),
    getParameter: () => [0, 0, 640, 480], isEnabled: () => true, getUniform: () => 0,
    checkFramebufferStatus: () => 1, FRAMEBUFFER_COMPLETE: 1,
    getError: () => state.error, isContextLost: () => state.lost,
    readPixels: vi.fn((_x: number, _y: number, width: number, _height: number, _format: number, _type: number, bytes: Uint8Array) => {
      for (let i = 0; i < width; i++) bytes.set([55 + i, 0, 0, 255], i * 4);
      if (state.bad >= 0) bytes[state.bad] ^= 1;
    }),
    drawArrays: vi.fn(), deleteTexture: vi.fn(), deleteRenderbuffer: vi.fn(),
    deleteFramebuffer: vi.fn(), viewport: vi.fn(), enable: vi.fn(),
  };
  const gl = new Proxy(calls, {
    get: (obj, k) => Reflect.get(obj, k) ?? (String(k).toUpperCase() === k ? 10 : () => {}),
  }) as unknown as WebGL2RenderingContext;
  const uniforms = new Proxy({}, { get: () => ({}) });
  return { state, calls, renderer: { gl, uniforms, program: {} as WebGLProgram, begin: vi.fn() } };
}

describe('direct terrain arithmetic check', () => {
  it('checks the selected pixels once per linked program, including after restoration', () => {
    const { renderer, calls } = fixture();
    checkTerrainArithmetic(renderer);
    checkTerrainArithmetic(renderer);
    expect(calls.drawArrays).toHaveBeenCalledTimes(4);
    expect(calls.readPixels).toHaveBeenCalledOnce();
    renderer.program = {} as WebGLProgram;
    checkTerrainArithmetic(renderer);
    expect(calls.readPixels).toHaveBeenCalledTimes(2);
    const chromium = { ...renderer, program: {} as WebGLProgram, chromiumTerrain: true };
    checkTerrainArithmetic(chromium);
    expect(calls.readPixels.mock.lastCall?.[2]).toBe(8);
  });

  it.each([0, 4, 8, 12, 5, 10, 15])('rejects a divergent byte at %i without caching success', bad => {
    const { renderer, calls, state } = fixture();
    state.bad = bad;
    expect(() => checkTerrainArithmetic(renderer)).toThrow('Terrain arithmetic check failed');
    expect(calls.deleteTexture).toHaveBeenCalledTimes(4);
    expect(calls.deleteFramebuffer).toHaveBeenCalledOnce();
    expect(calls.deleteRenderbuffer).toHaveBeenCalledOnce();
    expect(calls.enable).toHaveBeenCalledOnce();
    expect(calls.viewport).toHaveBeenLastCalledWith(0, 0, 640, 480);
    state.bad = -1;
    checkTerrainArithmetic(renderer);
    expect(calls.readPixels).toHaveBeenCalledTimes(2);
  });

  it('rejects GL errors and context loss even with the expected bytes', () => {
    const { renderer, state } = fixture();
    state.error = 0x0502;
    expect(() => checkTerrainArithmetic(renderer)).toThrow('Terrain arithmetic readback failed');
    state.error = 0;
    state.lost = true;
    expect(() => checkTerrainArithmetic(renderer)).toThrow('Terrain arithmetic readback failed');
  });
});
