import { afterEach, expect, it, vi } from 'vitest';
import { GLTerrainRenderer } from '../src/telescope/terrain-renderer';

const upload = vi.hoisted(() => ({
  texture: vi.fn(() => ({})), release: vi.fn(), palette: vi.fn(), atlas: {},
}));
vi.mock('virtual:instant-terrain-shaders', () => ({
  TERRAIN_VS: 'void main() {}',
  TERRAIN_FS: 'uniform highp usampler2D u_chunkTex; uniform ivec2 u_originInt; uniform vec2 u_originFrac; ' +
    'uniform ivec2 u_vpOrigin; uniform bool u_materialIdOut; uniform bool u_matDetail; uniform bool u_engineTerrain;',
}));
vi.mock('noita-telescope-full-pixels/utils.js', () => ({ getWorldSize: () => 70, getWorldCenter: () => 35 }));
vi.mock('../src/telescope/terrain-resources', () => ({
  buildTerrainResources: () => ({ palette: {}, paletteLUT: new Uint8Array(1024), stats: {} }),
}));
vi.mock('../src/telescope/terrain-chunks', () => ({ buildChunkTextures: vi.fn(), buildNoiseTable512: vi.fn() }));
vi.mock('../src/telescope/terrain-engine', () => ({
  buildEngineResources: () => ({ chunk: new Uint16Array(3360), width: 70 }),
  buildEngineTable: vi.fn(), buildSinHashAndGrids: vi.fn(), surfaceNoisePhase: () => .25,
}));
vi.mock('../src/telescope/terrain-material-table', () => ({ buildMatColorTable: vi.fn() }));
vi.mock('../src/telescope/terrain-material-atlas', () => ({
  getMaterialAtlas: () => upload.atlas, buildPaletteMaterialTable: vi.fn(), buildFillMaterialTable: vi.fn(),
}));
vi.mock('../src/telescope/terrain-palette', () => ({ buildPaletteLUT: () => new Uint8Array(1024) }));
vi.mock('../src/telescope/terrain-textures', () => ({
  ...Object.fromEntries(['Chunk', 'Foreground', 'Noise', 'Indirection', 'RegionMeta', 'RegionAtlas', 'Palette',
    'MaterialAtlas', 'MaterialMeta', 'PaletteMaterial', 'FillMaterial', 'CoverageLattice', 'MaterialLattice',
    'EngineChunk', 'FloatTable', 'R32F'].map(key => ['create' + key + 'Texture', upload.texture])),
  deleteTerrainTextures: upload.release, maxTextureSize: () => 8192, updatePaletteTexture: upload.palette,
}));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

function fixture() {
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, TEXTURE0: 50, TEXTURE_2D: 51,
    TRIANGLES: 4, MAX_TEXTURE_SIZE: 6, FRAMEBUFFER_COMPLETE: 7,
    DRAW_FRAMEBUFFER_BINDING: 8, READ_FRAMEBUFFER_BINDING: 9, PIXEL_PACK_BUFFER_BINDING: 10,
    DRAW_FRAMEBUFFER: 11, READ_FRAMEBUFFER: 12, PIXEL_PACK_BUFFER: 13, CONDITION_SATISFIED: 14, TIMEOUT_EXPIRED: 15,
    createProgram: vi.fn(() => ({})), createShader: () => ({}), getProgramParameter: () => true,
    shaderSource() {}, compileShader() {}, attachShader() {}, deleteShader() {}, linkProgram() {}, disable() {},
    getUniformLocation: (_: unknown, name: string) => name, useProgram() {}, activeTexture() {},
    clearColor() {}, clear: vi.fn(), viewport: vi.fn(), bindTexture: vi.fn(), getError: () => 0,
    uniform2f: vi.fn(), uniform2i: vi.fn(), uniform1f: vi.fn(), uniform1i: vi.fn(), drawArrays: vi.fn(),
    createTexture: () => ({}), createFramebuffer: () => ({}), createBuffer: () => ({}),
    getParameter: (p: number) => p === 6 ? 8192 : 'prior' + p,
    texStorage2D() {}, bindFramebuffer: vi.fn(), framebufferTexture2D() {}, checkFramebufferStatus: vi.fn(() => 7),
    bufferData() {}, bindBuffer: vi.fn(), readPixels: vi.fn(), fenceSync: vi.fn(() => ({})), flush() {},
    clientWaitSync: vi.fn(() => 14), deleteSync: vi.fn(), deleteTexture: vi.fn(), deleteFramebuffer: vi.fn(),
    deleteBuffer: vi.fn(), isContextLost: () => false,
    getBufferSubData: (_: number, offset: number, tile: Uint8Array) => tile.fill(1 + offset / tile.length),
  };
  const canvas = Object.assign(new EventTarget(), { getContext: () => gl, width: 1, height: 1 });
  vi.stubGlobal('document', { createElement: () => canvas });
  const renderer = new GLTerrainRenderer(), layers = [{}], biomes = {};
  const options = { seed: 17, generatorConfig: {}, engineTerrain: true, lut: { clearSpawnPixels: true } };
  const init = () => renderer.ensureResources(layers, biomes, options);
  const view = { width: 319, height: 107, camX: -241.037, camY: 187.57, camZ: .077, pw: -1, pwVertical: 1,
    materialTextures: true, engineTerrain: true, edgeNoise: true };
  const rect = { x0: -37, y0: 612, w: 13, h: 7 };
  return { gl, canvas, renderer, layers, biomes, options, init, view, rect };
}

it('loads the standalone bake once, updates only a changed palette, and retains the linked program', () => {
  const f = fixture(), r = f.renderer;
  // The native GLES shim returns zero from getError and has no NO_ERROR field.
  expect(f.init()).toBe(true);
  const { program, textures } = r;
  expect(r.engineReady).toBe(true);
  expect(f.init()).toBe(true);
  expect(upload.palette).not.toHaveBeenCalled();
  expect(upload.texture).toHaveBeenCalledTimes(16);
  f.options.lut.clearSpawnPixels = false;
  expect(f.init()).toBe(true);
  expect(upload.palette).toHaveBeenCalledOnce();
  expect(r.textures).toBe(textures);
  f.options.generatorConfig = {};
  expect(f.init()).toBe(true);
  expect(upload.release).toHaveBeenCalledWith(f.gl, textures);
  expect(r.textures).not.toBe(textures);
  r.invalidate();
  expect(r.program).toBe(program);
  expect(r.render(f.view)).toBeNull();
  expect(r.engineChunkModes).toBeNull();
});

it('preserves the cropped parent origin, destination and owned draw callback without clearing adjacent pixels', () => {
  const f = fixture(), r = f.renderer, gl = f.gl;
  f.init();
  const target = { x: 45, y: 72, draw: vi.fn() };
  const view = { ...f.view, target, sampleWidth: 3840, sampleHeight: 2082, sampleOffsetX: 77, sampleOffsetY: 3 };
  expect(r.render(view)).toBe(f.canvas);
  expect(gl.viewport).toHaveBeenCalledWith(45, 72, 319, 107);
  expect(gl.clear).not.toHaveBeenCalled();
  expect([f.canvas.width, f.canvas.height]).toEqual([1, 1]);
  expect(target.draw).toHaveBeenCalledOnce();
  expect(gl.drawArrays).not.toHaveBeenCalled();
  const x = view.camX - 1920 / view.camZ - 17920 - 35840;
  const y = view.camY - 1041 / view.camZ - 7168 + 24576;
  expect(gl.uniform2i).toHaveBeenCalledWith('u_originInt', Math.floor(x), Math.floor(y));
  expect(gl.uniform2f).toHaveBeenCalledWith('u_originFrac', x - Math.floor(x), y - Math.floor(y));
  expect(gl.uniform2i).toHaveBeenCalledWith('u_vpOrigin', -32, 75);
  r.render(f.view);
  expect(gl.clear).toHaveBeenCalledOnce();
  expect([f.canvas.width, f.canvas.height]).toEqual([319, 107]);
  expect(gl.uniform1i.mock.calls.filter(([name]) => name === 'u_chunkTex')).toEqual([['u_chunkTex', 0]]);
  expect(gl.bindTexture).toHaveBeenCalledTimes(32);
});

it('honors an externally supplied program and releases only owned texture handles', () => {
  const f = fixture(), r = f.renderer;
  f.init();
  const live = Object.assign(new GLTerrainRenderer(), { gl: f.gl, canvas: f.canvas, program: r.program,
    uniforms: r.uniforms, textures: r.textures, resources: r.resources });
  expect(live.engineReady).toBe(true);
  const chunk = {};
  live.textures = { ...r.textures, chunk };
  live.render(f.view);
  expect(f.gl.bindTexture.mock.calls[0][1]).toBe(chunk);
  expect(f.gl.createProgram).toHaveBeenCalledOnce();
  live.textures = null;
  live.invalidate();
  expect(upload.release).not.toHaveBeenCalled();
});

it('cleans a partially allocated texture set when an upload fails', () => {
  const f = fixture();
  upload.texture.mockReturnValueOnce({}).mockImplementationOnce(() => { throw Error('allocation refused'); });
  expect(f.init()).toBe(false);
  expect(f.renderer.failed).toBe('allocation refused');
  expect(upload.release).toHaveBeenCalledWith(f.gl, { atlas: {} });
  expect(f.renderer.textures).toBeNull();
  f.renderer.invalidate();
  expect(f.init()).toBe(true);
});

it('restores framebuffer, buffer and uniforms while unpacking two asynchronous material rectangles', async () => {
  vi.useFakeTimers();
  const f = fixture(), r = f.renderer, gl = Object.assign(f.gl, { NO_ERROR: 0 });
  f.init();
  gl.clientWaitSync.mockReturnValueOnce(gl.TIMEOUT_EXPIRED);
  const pending = r.resolveMaterialTiles([f.rect, { ...f.rect, x0: 80 }]);
  expect(gl.uniform1i).toHaveBeenLastCalledWith('u_materialIdOut', 0);
  expect(gl.uniform2i).toHaveBeenLastCalledWith('u_vpOrigin', 0, 0);
  expect(gl.bindFramebuffer).toHaveBeenCalledWith(gl.DRAW_FRAMEBUFFER, 'prior8');
  expect(gl.bindFramebuffer).toHaveBeenCalledWith(gl.READ_FRAMEBUFFER, 'prior9');
  expect(gl.bindBuffer).toHaveBeenLastCalledWith(gl.PIXEL_PACK_BUFFER, 'prior10');
  expect(gl.readPixels.mock.calls.map(row => row.at(-1))).toEqual([0, 13 * 7 * 4]);
  await vi.advanceTimersByTimeAsync(16);
  expect((await pending)?.map(tile => tile[0])).toEqual([1, 2]);
  expect(gl.deleteBuffer).toHaveBeenCalledOnce();
  expect(gl.deleteSync).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it('cancels pending buffers on invalidation and requires a fresh upload and link after a context loss', async () => {
  vi.useFakeTimers();
  const f = fixture(), r = f.renderer;
  Object.assign(f.gl, { NO_ERROR: 0 });
  f.init();
  const program = r.program;
  const a = r.resolveMaterialTiles([f.rect]);
  r.invalidate();
  expect(await a).toBeNull();
  expect(f.init()).toBe(true);
  expect(r.program).toBe(program);
  const b = r.resolveMaterialTiles([f.rect]);
  const event = new Event('webglcontextlost', { cancelable: true });
  f.canvas.dispatchEvent(event);
  expect(event.defaultPrevented).toBe(true);
  expect(await b).toBeNull();
  expect(f.gl.deleteBuffer).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
  expect(r.ready).toBe(false);
  expect(f.init()).toBe(false);
  f.canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(r.ready).toBe(false);
  expect(f.init()).toBe(true);
  expect(r.program).not.toBe(program);
});

it('declines malformed or oversized batches before allocating buffers and releases incomplete targets', async () => {
  const f = fixture(), r = f.renderer;
  const gl = Object.assign(f.gl, { NO_ERROR: 0 });
  f.init();
  for (const rects of [[], [{ ...f.rect, x0: NaN }], [f.rect, { ...f.rect, w: 17 }],
    [{ ...f.rect, w: 8193 }], [{ ...f.rect, h: 0 }]]) {
    expect(await r.resolveMaterialTiles(rects)).toBeNull();
  }
  expect(gl.bindFramebuffer).not.toHaveBeenCalled();
  gl.checkFramebufferStatus.mockReturnValueOnce(0);
  expect(await r.resolveMaterialTiles([f.rect])).toBeNull();
  expect(gl.deleteFramebuffer).toHaveBeenCalledOnce();
  expect(gl.deleteTexture).toHaveBeenCalledOnce();
  expect(gl.deleteBuffer).toHaveBeenCalledOnce();
  expect(gl.bindFramebuffer).toHaveBeenLastCalledWith(gl.READ_FRAMEBUFFER, 'prior9');
  expect(gl.readPixels).not.toHaveBeenCalled();
});

it('unwinds the fence, pack buffer and temporary material flags on a failed submission', () => {
  const f = fixture(), r = f.renderer;
  const gl = Object.assign(f.gl, { NO_ERROR: 0, flush() { throw Error('submission failed'); } });
  f.init();
  expect(() => r.resolveMaterialTiles([f.rect])).toThrow('submission failed');
  expect(gl.deleteSync).toHaveBeenCalledOnce();
  expect(gl.deleteBuffer).toHaveBeenCalledOnce();
  expect(gl.deleteTexture).toHaveBeenCalledOnce();
  expect(gl.deleteFramebuffer).toHaveBeenCalledOnce();
  expect(gl.uniform1i).toHaveBeenLastCalledWith('u_materialIdOut', 0);
  expect(gl.uniform2i).toHaveBeenLastCalledWith('u_vpOrigin', 0, 0);
  expect(gl.bindBuffer).toHaveBeenLastCalledWith(gl.PIXEL_PACK_BUFFER, 'prior10');
  expect(r.render(f.view)).toBe(f.canvas);
});
