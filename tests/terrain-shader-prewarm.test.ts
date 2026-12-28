import { afterEach, expect, it, vi } from "vitest";
import { linkTerrainProgram } from '../src/telescope/terrain-shader-program';
import { prewarmViewportProgram, type ViewportProgram } from '../src/telescope/gpu-viewport-compositor';

vi.mock("virtual:instant-terrain-shaders", () => ({
  TERRAIN_VS: "void main() {}",
  TERRAIN_FS: "uniform int u_verticalPlane; void main() {}",
}));

import {
  createTerrainWebGL2Context,
  prewarmTerrainShader,
} from "../src/telescope/terrain-shader-prewarm";

function context() {
  const state = { complete: true, linked: true };
  const completion = 0x91b1;
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    LINK_STATUS: 0x8b82,
    COLOR: 0x1800,
    clearBufferfv: vi.fn(),
    COMPILE_STATUS: 0x8b81,
    BLEND: 0x0be2,
    DEPTH_TEST: 0x0b71,
    disable: vi.fn(),
    createProgram: vi.fn(() => ({})),
    createShader: vi.fn(() => ({})),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    flush: vi.fn(),
    getExtension: vi.fn(() => ({ COMPLETION_STATUS_KHR: completion })),
    getProgramParameter: vi.fn((_program: object, parameter: number) =>
      parameter === completion ? state.complete : state.linked,
    ),
    getShaderParameter: vi.fn(() => true),
    getProgramInfoLog: vi.fn(() => "link refused"),
    getShaderInfoLog: vi.fn(() => ""),
    getUniformLocation: vi.fn((program: object, name: string) => ({
      program,
      name,
    })),
    getError: vi.fn(() => 0),
    isContextLost: vi.fn(() => false),
    deleteProgram: vi.fn(),
    deleteShader: vi.fn(),
  };
  return { gl, state };
}

function renderer() {
  const gpu = context();
  return {
    ...gpu,
    renderer: {
      gl: gpu.gl,
      initContext: vi.fn(() => true),
      program: null as object | null,
      uniforms: null as Record<string, unknown> | null,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('links the viewport once per live context and drops a program completed after release', async () => {
  const { gl } = context();
  const shared: ViewportProgram = {};
  prewarmViewportProgram(gl as any, shared);
  prewarmViewportProgram(gl as any, shared);
  await shared.warming;
  expect(gl.linkProgram).toHaveBeenCalledOnce();
  expect(gl.clearBufferfv).not.toHaveBeenCalled(); // KHR completion needs no fence.
  expect(shared.program).toBe(gl.createProgram.mock.results[0].value);
  const obsolete: ViewportProgram = {};
  prewarmViewportProgram(gl as any, obsolete);
  obsolete.released = true;
  await obsolete.warming;
  expect(obsolete.program).toBeUndefined();
  expect(gl.deleteProgram).toHaveBeenCalledWith(gl.createProgram.mock.results[1].value);
});

it("uses a default adapter when the preferred worker adapter is unavailable", () => {
  const gpu = context();
  const getContext = vi.fn((_type, attributes) =>
    attributes.powerPreference === "default" ? gpu.gl : null,
  );
  expect(createTerrainWebGL2Context({ getContext } as any)).toBe(gpu.gl);
  expect(getContext.mock.calls.map((call) => call[1].powerPreference)).toEqual([
    "high-performance",
    "default",
  ]);
  expect(getContext.mock.calls[1][1]).toMatchObject({
    alpha: true,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: true,
    preserveDrawingBuffer: false,
  });
});

it("does not request another adapter after successful context creation", () => {
  const gpu = context(),
    getContext = vi.fn(() => gpu.gl);
  expect(createTerrainWebGL2Context({ getContext } as any)).toBe(gpu.gl);
  expect(getContext).toHaveBeenCalledOnce();
});

it("recovers main-context initialization without changing context-loss behavior", async () => {
  const gpu = context();
  const handlers = new Map<string, (event: any) => void>();
  const canvas = {
    getContext: vi.fn(() => gpu.gl),
    addEventListener: vi.fn((name, handler) => handlers.set(name, handler)),
  };
  vi.stubGlobal("document", { createElement: vi.fn(() => canvas) });
  const renderer: any = {
    initContext: vi.fn(() => !!renderer.gl),
    gl: null,
    program: null,
    failed: "WebGL2 unavailable",
  };
  await prewarmTerrainShader(renderer);
  expect(canvas.getContext).toHaveBeenCalledExactlyOnceWith(
    "webgl2",
    expect.objectContaining({ powerPreference: "default" }),
  );
  expect(renderer.canvas).toBe(canvas);
  expect(renderer.gl).toBe(gpu.gl);
  expect(renderer.failed).toBeNull();
  expect(gpu.gl.compileShader).toHaveBeenCalledTimes(2);
  renderer.textures = { atlas: {} };
  const lost = { preventDefault: vi.fn() };
  handlers.get("webglcontextlost")!(lost);
  expect(lost.preventDefault).toHaveBeenCalledOnce();
  expect(renderer.contextLost).toBe(true);
  expect(renderer.textures).toBeNull();
  expect(renderer.program).toBeNull();
  handlers.get("webglcontextrestored")!({});
  await prewarmTerrainShader(renderer);
  expect(renderer.contextLost).toBe(false);
  expect(gpu.gl.compileShader).toHaveBeenCalledTimes(4);
});

it("still reports unavailable WebGL2 if both adapter preferences fail", async () => {
  const getContext = vi.fn(() => null);
  expect(createTerrainWebGL2Context({ getContext } as any)).toBeNull();
  expect(getContext).toHaveBeenCalledTimes(2);
  vi.stubGlobal("document", { createElement: () => ({ getContext }) });
  const gpu = context();
  const renderer = {
    gl: null,
    initContext: () => false,
    failed: "WebGL2 unavailable",
  };
  await expect(prewarmTerrainShader(renderer)).rejects.toThrow(
    "WebGL2 unavailable",
  );
  expect(getContext).toHaveBeenCalledTimes(3);
  expect(gpu.gl.compileShader).not.toHaveBeenCalled();
});

it("coalesces concurrent prewarm calls while shader completion is pending", async () => {
  vi.useFakeTimers();
  const gpu = renderer();
  gpu.state.complete = false;
  const first = prewarmTerrainShader(gpu.renderer);
  const second = prewarmTerrainShader(gpu.renderer);
  expect(second).toBe(first);
  expect(gpu.gl.createProgram).toHaveBeenCalledOnce();
  expect(gpu.renderer.program).toBeNull();
  gpu.state.complete = true;
  await vi.advanceTimersByTimeAsync(8);
  await Promise.all([first, second]);
  expect(gpu.gl.compileShader).toHaveBeenCalledTimes(2);
  expect(gpu.renderer.program).not.toBeNull();
});

it('initializes only unused startup canvases behind a link fence, preserving an existing view', async () => {
  const { gl } = context();
  gl.getExtension.mockReturnValue(null as any);
  const fenceSync = vi.fn(() => ({}));
  Object.assign(gl, { fenceSync, clientWaitSync: () => 0x911c, deleteSync: vi.fn(), CONDITION_SATISFIED: 0x911c });
  const shared: ViewportProgram = {};
  prewarmViewportProgram(gl as any, shared);
  await shared.warming;
  expect(shared.program).toBeDefined();
  expect(gl.clearBufferfv).toHaveBeenCalledExactlyOnceWith(gl.COLOR, 0, new Float32Array(4));
  expect(fenceSync.mock.invocationCallOrder[0]).toBeLessThan(gl.clearBufferfv.mock.invocationCallOrder[0]);
  expect(gl.clearBufferfv.mock.invocationCallOrder[0]).toBeLessThan(gl.flush.mock.invocationCallOrder[0]);
  await linkTerrainProgram(gl as any, {} as WebGLProgram, '', '', { signal: new AbortController().signal });
  expect(gl.flush).toHaveBeenCalledTimes(2);
  expect(gl.clearBufferfv).toHaveBeenCalledOnce();
});

it("keeps the page responsive while a driver without parallel compile links terrain", async () => {
  vi.useFakeTimers();
  const gpu = renderer();
  gpu.gl.getExtension.mockReturnValue(null as any);
  const fence = {};
  const clientWaitSync = vi.fn().mockReturnValueOnce(0x911b).mockReturnValue(0x911c);
  const deleteSync = vi.fn();
  Object.assign(gpu.gl, { fenceSync: () => fence, clientWaitSync, deleteSync,
    SYNC_FLUSH_COMMANDS_BIT: 1, CONDITION_SATISFIED: 0x911c, WAIT_FAILED: 0x911d });
  const warm = prewarmTerrainShader(gpu.renderer);
  expect(gpu.gl.flush).toHaveBeenCalledOnce();
  expect(gpu.gl.clearBufferfv).toHaveBeenCalledExactlyOnceWith(gpu.gl.COLOR, 0, new Float32Array(4));
  expect(clientWaitSync).toHaveBeenCalledWith(fence, 0, 0);
  expect(gpu.gl.getProgramParameter).not.toHaveBeenCalled();
  expect(gpu.gl.getUniformLocation).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(8);
  await warm;
  expect(gpu.gl.getProgramParameter).toHaveBeenCalledWith(gpu.renderer.program, gpu.gl.LINK_STATUS);
  expect(deleteSync).toHaveBeenCalledWith(fence);
});

it("flushes the link once even when a cold driver needs many fence polls", async () => {
  vi.useFakeTimers();
  const gpu = renderer();
  gpu.gl.getExtension.mockReturnValue(null as any);
  const clientWaitSync = vi.fn().mockReturnValue(0x911b);
  Object.assign(gpu.gl, { fenceSync: () => ({}), clientWaitSync, deleteSync: vi.fn(),
    SYNC_FLUSH_COMMANDS_BIT: 1, CONDITION_SATISFIED: 0x911c });
  const warm = prewarmTerrainShader(gpu.renderer);
  await vi.advanceTimersByTimeAsync(800);
  expect(gpu.renderer.program).toBeNull();
  expect(clientWaitSync).toHaveBeenCalledTimes(101);
  clientWaitSync.mockReturnValue(0x911c);
  await vi.advanceTimersByTimeAsync(8);
  await warm;
  expect(gpu.gl.flush).toHaveBeenCalledOnce();
  expect(clientWaitSync.mock.calls.every(([, flags, timeout]) => flags === 0 && timeout === 0)).toBe(true);
  expect(gpu.renderer.program).not.toBeNull();
});

it("reuses an already valid program without compiling or linking again", async () => {
  const gpu = renderer();
  await prewarmTerrainShader(gpu.renderer);
  const program = gpu.renderer.program;
  await prewarmTerrainShader(gpu.renderer);
  await prewarmTerrainShader(gpu.renderer);
  expect(gpu.renderer.program).toBe(program);
  expect(gpu.gl.createProgram).toHaveBeenCalledOnce();
  expect(gpu.gl.compileShader).toHaveBeenCalledTimes(2);
  expect(gpu.gl.linkProgram).toHaveBeenCalledOnce();
});

it("compiles again for the same renderer after its context restores without a program", async () => {
  const gpu = renderer();
  await prewarmTerrainShader(gpu.renderer);
  const oldProgram = gpu.renderer.program;
  const oldUniforms = gpu.renderer.uniforms;
  // Context loss clears the renderer's program. A restored context needs new
  // GL objects even though the renderer used as the WeakMap key is unchanged.
  const restored = context();
  gpu.renderer.gl = restored.gl;
  gpu.renderer.program = null;
  gpu.renderer.uniforms = null;
  await prewarmTerrainShader(gpu.renderer);
  expect(restored.gl.createProgram).toHaveBeenCalledOnce();
  expect(restored.gl.compileShader).toHaveBeenCalledTimes(2);
  expect(gpu.renderer.program).not.toBeNull();
  expect(gpu.renderer.program).not.toBe(oldProgram);
  expect(gpu.renderer.uniforms).not.toBe(oldUniforms);
  expect(gpu.renderer.uniforms).toEqual({
    u_verticalPlane: {
      program: gpu.renderer.program,
      name: "u_verticalPlane",
    },
  });
});

it("releases a failed compilation and permits a successful retry", async () => {
  const gpu = renderer();
  gpu.state.linked = false;
  await expect(prewarmTerrainShader(gpu.renderer)).rejects.toThrow(
    "link refused",
  );
  expect(gpu.renderer.program).toBeNull();
  expect(gpu.gl.deleteProgram).toHaveBeenCalledOnce();
  expect(gpu.gl.deleteShader).toHaveBeenCalledTimes(2);
  gpu.state.linked = true;
  await prewarmTerrainShader(gpu.renderer);
  expect(gpu.gl.createProgram).toHaveBeenCalledTimes(2);
  expect(gpu.gl.compileShader).toHaveBeenCalledTimes(4);
  expect(gpu.gl.deleteShader).toHaveBeenCalledTimes(4);
  expect(gpu.renderer.program).not.toBeNull();
});

it.each([
  ['Windows NT 10.0; Win64; x64', 'Firefox/145.0', true, true],
  ['Windows NT 10.0; Win64; x64', 'Firefox/145.0', false, false],
  ['Windows NT 10.0; Mobile', 'Firefox/145.0', true, false],
  ['Windows NT 10.0; Tablet', 'Firefox/145.0', true, false],
  ['Windows NT 10.0; Android', 'Firefox/145.0', true, false],
  ['Linux x86_64', 'Firefox/145.0', true, false],
  ['Windows NT 10.0', 'Chrome/145.0', true, true],
  ['Linux x86_64', 'Chrome/145.0', true, false],
] as const)('reserves the shader check for desktop direct terrain on %s %s (direct %s)',
  async (system, browser, directTerrain, eligible) => {
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (' + system + ') ' + browser });
    const gpu = renderer();
    const getParameter = vi.fn(() => 16384);
    Object.assign(gpu.gl, { getParameter, drawArraysInstanced: vi.fn() });
    // The synthetic shader lacks the required expressions. Eligible programs
    // must abandon the alternate link and still compile the ordinary one.
    const page = { ...gpu.renderer, directTerrain };
    await prewarmTerrainShader(page);
    expect(getParameter).toHaveBeenCalledTimes(eligible ? 1 : 0);
    expect(gpu.gl.deleteProgram).toHaveBeenCalledTimes(eligible ? 1 : 0);
    expect(gpu.gl.linkProgram).toHaveBeenCalledOnce();
    expect(page.uniforms?.u_verticalPlane).toBeTruthy();
  });
