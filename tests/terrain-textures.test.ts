import { expect, it, vi } from 'vitest';
import * as original from '../lib/noita-telescope-vm/js/gl/textures.js';
import { EDGE_SIGNS } from '../lib/noita-telescope-vm/js/edge_noise.js';
import { terrainNoiseTexels } from '../src/telescope/terrain-noise';
import * as textures from '../src/telescope/terrain-textures';

function capture() {
  const object = { texture: true };
  const calls = {
    createTexture: vi.fn((): WebGLTexture | null => object),
    bindTexture: vi.fn(), texParameteri: vi.fn(), texImage2D: vi.fn(), texSubImage2D: vi.fn(),
    pixelStorei: vi.fn(), deleteTexture: vi.fn(), getParameter: vi.fn(() => 8192),
  };
  const gl = new Proxy(calls, {
    get: (target, key) => key in target ? Reflect.get(target, key) : key,
  }) as unknown as WebGL2RenderingContext;
  return { gl, calls, object };
}

function fixture() {
  const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 29 + 17) & 255);
  const size = { width: 3, height: 2 };
  const f = new Float32Array([.125, -0, -71, 1e-14, 65537, 15.5]);
  const indices = new Uint16Array([0, 7, 255, 256, 16384, 65535]);
  const regions = [{ atlasX: 27, atlasY: 31, width: 7, mapH: 19, worldOriginX: -131072, worldOriginY: 1193,
    flags: 6, biomeColor: 0xf471da }];
  return { bytes, size, f, indices, regions };
}

it('matches every reference upload format, byte, sampler parameter and palette update', () => {
  const { bytes, size, f, indices, regions } = fixture();
  const cases = {
    createRegionAtlasTexture: [{ ...size, data: bytes(6) }],
    createIndirectionTexture: [{ ...size, flags: bytes(6), slots: indices }],
    createRegionMetaTexture: [regions],
    createChunkTexture: [{ ...size, chunk: bytes(24) }],
    createForegroundTexture: [{ ...size, fg: bytes(24).reverse() }],
    createPaletteTexture: [bytes(1024)],
    createMaterialAtlasTexture: [{ ...size, data: bytes(24) }],
    createMaterialMetaTexture: [{ meta: indices }, { data: Uint16Array.from({ length: 2048 }, (_, i) => i) }],
    createPaletteMaterialTexture: [bytes(512)],
    createFillMaterialTexture: [bytes(6), 3],
    createCoverageLatticeTexture: [{ GW: 3, GH: 2, cov: f }],
    createMaterialLatticeTexture: [{ GW: 3, GH: 2, mat: indices }],
    createEngineChunkTexture: [{ ...size, chunk: indices }],
    createR32FTexture: [{ ...size, data: f }],
    createFloatTableTexture: [{ ...size, data: Float32Array.from(bytes(24)) }],
    updatePaletteTexture: [{}, bytes(1024)],
  };
  for (const [name, args] of Object.entries(cases)) {
    const expected = capture(), actual = capture();
    const run = (source: object, gl: WebGL2RenderingContext) => Reflect.get(source, name)(gl, ...args);
    expect(run(textures, actual.gl), name).toEqual(run(original, expected.gl));
    for (const key of Object.keys(actual.calls) as Array<keyof typeof actual.calls>)
      expect(actual.calls[key].mock.calls, name + '.' + key).toEqual(expected.calls[key].mock.calls);
  }
});

it('uses the exact expanded noise layout shared by prewarm and viewport shaders', () => {
  const { gl, calls } = capture(), table = { width: 512, height: 3, data: fixture().bytes(1536) };
  textures.createNoiseTexture(gl, table);
  const args = calls.texImage2D.mock.calls[0];
  expect(args.slice(0, 8)).toEqual(['TEXTURE_2D', 0, 'RGBA8UI', 256, 512, 0, 'RGBA_INTEGER', 'UNSIGNED_BYTE']);
  expect(Buffer.from(args[8]).equals(Buffer.from(terrainNoiseTexels(table, EDGE_SIGNS)))).toBe(true);
});

it('rejects truncated and incompatible layouts before a native client can read past its view', () => {
  const { gl, calls } = capture(), { size, indices, bytes } = fixture();
  expect(() => textures.createRegionAtlasTexture(gl, { ...size, data: bytes(5) })).toThrow();
  expect(() => textures.createMaterialAtlasTexture(gl, { ...size, data: bytes(6) })).toThrow();
  expect(() => textures.createFillMaterialTexture(gl, bytes(8), 3)).toThrow();
  expect(() => textures.createIndirectionTexture(gl, { ...size, slots: indices, flags: bytes(3) })).toThrow();
  expect(() => textures.createR32FTexture(gl, { ...size, data: indices as unknown as Float32Array })).toThrow();
  expect(() => textures.updatePaletteTexture(gl, {}, bytes(1000))).toThrow();
  expect(calls.createTexture).not.toHaveBeenCalled();
  expect(calls.texSubImage2D).not.toHaveBeenCalled();
});

it('cleans partially constructed textures exactly once while leaving transferred handles alive', () => {
  const { gl, calls, object } = capture(), data = fixture().bytes(1024);
  calls.texImage2D.mockImplementationOnce(() => { throw new Error('device upload'); });
  expect(() => textures.createPaletteTexture(gl, data)).toThrow('device upload');
  expect(calls.deleteTexture).toHaveBeenCalledWith(object);
  calls.createTexture.mockReturnValueOnce(null);
  expect(() => textures.createPaletteTexture(gl, data)).toThrow('allocate');
  expect(textures.createPaletteTexture(gl, data)).toBe(object);
  expect(calls.deleteTexture).toHaveBeenCalledOnce();
  expect(textures.maxTextureSize(gl)).toBe(8192);
  textures.deleteTerrainTextures(gl, { palette: object });
  expect(calls.deleteTexture).toHaveBeenCalledTimes(2);
});
