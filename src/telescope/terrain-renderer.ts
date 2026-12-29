/*!
 * Adapted from noita-telescope-vm/js/gl/terrain_renderer.js.
 * MIT License
 *
 * Copyright (c) 2026 Lymm
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { drawTerrainRect } from './terrain-point-draw';
import { TERRAIN_FS, TERRAIN_VS } from 'virtual:instant-terrain-shaders';
import { WORLD_HEIGHT, WORLD_TOP } from './terrain-metadata';
import { createTerrainWebGL2Context } from './terrain-shader-prewarm';
import { readTerrainMaterials } from './terrain-material-readback';
import type { LiquidMaterialRect } from './liquid-material-query';
import { getWorldCenter, getWorldSize } from 'noita-telescope-full-pixels/utils.js';
import { buildTerrainResources } from './terrain-resources';
import { buildChunkTextures, buildNoiseTable512 } from './terrain-chunks';
import { buildEngineResources, buildEngineTable, buildSinHashAndGrids,
  surfaceNoisePhase } from './terrain-engine';
import { getMaterialAtlas, buildPaletteMaterialTable, buildFillMaterialTable } from './terrain-material-atlas';
import { buildMatColorTable } from './terrain-material-table';
import { buildPaletteLUT, type PaletteOptions } from './terrain-palette';
import {
  createChunkTexture, createForegroundTexture, createNoiseTexture, createIndirectionTexture,
  createRegionMetaTexture, createRegionAtlasTexture, createPaletteTexture, createMaterialAtlasTexture,
  createMaterialMetaTexture, createPaletteMaterialTexture, createFillMaterialTexture,
  createCoverageLatticeTexture, createMaterialLatticeTexture, createEngineChunkTexture,
  createFloatTableTexture, createR32FTexture, updatePaletteTexture, deleteTerrainTextures, maxTextureSize,
} from './terrain-textures';

type Uniforms = Record<string, WebGLUniformLocation | null>;
type Textures = Record<string, WebGLTexture>;
type View = {
  width: number; height: number; camX: number; camY: number; camZ: number;
  pw: number; pwVertical: number; edgeNoise?: boolean; materialTextures?: boolean; engineTerrain?: boolean;
  sampleWidth?: number; sampleHeight?: number; sampleOffsetX?: number; sampleOffsetY?: number;
  target?: { x: number; y: number; draw: () => void };
};
type Options = {
  isNGP?: boolean; gameMode?: string; seed?: number; engineTerrain?: boolean; generatorConfig?: object;
  lut?: PaletteOptions;
};

// Integer and float samplers must use separate units even when an optional
// texture is absent. Use compatible, already uploaded fallback storage.
const samplers = [
  ['u_chunkTex', 'chunk', 'chunk'], ['u_fgTex', 'fg', 'chunk'], ['u_noiseTex', 'noise', 'palette'],
  ['u_indirTex', 'indirection', 'chunk'], ['u_regionTex', 'regionMeta', 'chunk'],
  ['u_atlasTex', 'atlas', 'chunk'], ['u_paletteTex', 'palette', 'palette'],
  ['u_matAtlasTex', 'matAtlas', 'chunk'], ['u_matMetaTex', 'matMeta', 'chunk'],
  ['u_palMatTex', 'palMat', 'chunk'], ['u_fgMatTex', 'fgMat', 'chunk'],
  ['u_covTex', 'cov', 'palette'], ['u_latMatTex', 'latMat', 'chunk'], ['u_engChunkTex', 'engChunk', 'chunk'],
  ['u_engTableTex', 'engTable', 'palette'], ['u_sinHashTex', 'sinHash', 'palette'],
] as const;

/** The live driver arrives with a linked program. GPU baking and legacy
 * tile clients also support a synchronous first upload without prewarming. */
function link(gl: WebGL2RenderingContext) {
  const program = gl.createProgram();
  if (!program) throw Error('Could not allocate terrain program');
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, TERRAIN_VS], [gl.FRAGMENT_SHADER, TERRAIN_FS]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw Error('Could not allocate terrain shader');
      try {
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
      } finally { gl.deleteShader(shader); }
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS))
      throw Error(gl.getProgramInfoLog(program) || 'Terrain shader link failed');
    const uniforms: Uniforms = {};
    for (const match of TERRAIN_FS.matchAll(/uniform\s+(?:(?:highp|lowp|mediump)\s+)?\w+\s+(\w+)\s*;/g)) {
      uniforms[match[1]] = gl.getUniformLocation(program, match[1]);
    }
    return { program, uniforms };
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  }
}

/** One owned WebGL program for presentation, baking and liquid queries.
 * SharedInstantTerrainResources can supply a different set of textures
 * before any submission and retains ownership of those handles. */
export class GLTerrainRenderer {
  gl!: WebGL2RenderingContext;
  canvas!: HTMLCanvasElement | OffscreenCanvas;
  program: WebGLProgram | null = null;
  uniforms: Uniforms = {};
  textures: Textures | null = null;
  resources: any = null;
  contextLost = false;
  failed: string | null = null;
  mapWidth = 0;
  centerPx = 0;
  worldSizeX = 0;
  surfacePhase = 0;
  engineChunkModes: Uint16Array | null = null;
  engineChunkWidth = 0;
  buildMs = 0;
  stats: unknown;
  sourceKey: string | null = null;
  private source?: { layers: unknown[]; biomes: object; config?: object; atlas: unknown };
  private lutKey?: string;
  private assigned?: WebGLProgram;
  private pending = new Set<() => void>();

  get ready() {
    return !!(this.gl && this.program && this.textures && this.resources && !this.contextLost && !this.failed);
  }

  get engineReady() {
    const t = this.textures;
    return !!(this.ready && t?.matAtlas && t.matMeta && t.cov && t.latMat && t.engChunk && t.engTable && t.sinHash);
  }

  initContext(): boolean {
    if (this.gl || this.failed) return !!this.gl && !this.contextLost;
    if (typeof document === 'undefined') { this.failed = 'No terrain canvas'; return false; }
    const canvas = document.createElement('canvas');
    const gl = createTerrainWebGL2Context(canvas);
    if (!gl) { this.failed = 'WebGL2 unavailable'; return false; }
    this.canvas = canvas;
    this.gl = gl;
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    canvas.addEventListener('webglcontextlost', event => {
      event.preventDefault();
      this.contextLost = true;
      this.program = null;
      this.uniforms = {};
      this.assigned = undefined;
      this.invalidate();
    });
    canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false;
      this.sourceKey = null;
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
    });
    return true;
  }

  /** GPU bake and standalone tile upload. Both callers prepare the material
   * atlas before entering this synchronous function. The shared display
   * owner uploads its own plane sets and bypasses this path entirely. */
  ensureResources(layers: unknown[], biomeData: object, opts: Options = {}): boolean {
    if (!layers?.length || !biomeData || this.failed || this.contextLost || !this.initContext()) return false;
    const { isNGP = false, gameMode = 'normal', seed = 0, generatorConfig, engineTerrain, lut } = opts;
    const gl = this.gl, atlas = getMaterialAtlas();
    const key = JSON.stringify([layers.length, isNGP, gameMode, seed, !!engineTerrain, lut?.recolorMaterials !== false]);
    const lutKey = JSON.stringify(lut ?? {});
    try {
      if (this.ready && key === this.sourceKey && this.source?.layers === layers && this.source.biomes === biomeData
        && this.source.config === generatorConfig && this.source.atlas === atlas) {
        if (this.lutKey !== lutKey) {
          const palette = buildPaletteLUT(this.resources.palette, lut);
          updatePaletteTexture(gl, this.textures!.palette, palette);
          this.resources.paletteLUT = palette;
          this.lutKey = lutKey;
        }
        return true;
      }
      this.invalidate();
      const start = performance.now(), width = getWorldSize(isNGP, gameMode);
      if (!this.program) Object.assign(this, link(gl));
      const resources = buildTerrainResources(layers, biomeData, { isNGP, gameMode, lut, maxTextureSize: maxTextureSize(gl) });
      const chunks = buildChunkTextures(biomeData, width);
      const t: Textures = {};
      this.textures = t;
      t.atlas = createRegionAtlasTexture(gl, resources.atlas);
      t.regionMeta = createRegionMetaTexture(gl, resources.regions);
      t.indirection = createIndirectionTexture(gl, resources.indirection);
      t.palette = createPaletteTexture(gl, resources.paletteLUT);
      t.chunk = createChunkTexture(gl, chunks);
      t.fg = createForegroundTexture(gl, chunks);
      t.noise = createNoiseTexture(gl, buildNoiseTable512());
      if (atlas) {
        t.matAtlas = createMaterialAtlasTexture(gl, atlas);
        t.matMeta = createMaterialMetaTexture(gl, atlas, buildMatColorTable(atlas));
        t.palMat = createPaletteMaterialTexture(gl, buildPaletteMaterialTable(atlas, resources.palette));
        t.fgMat = createFillMaterialTexture(gl, buildFillMaterialTable(atlas, biomeData, width), width);
      }
      if (engineTerrain) {
        const engine = buildEngineResources(layers, biomeData, generatorConfig ?? {}, width);
        t.cov = createCoverageLatticeTexture(gl, engine.lattice);
        t.latMat = createMaterialLatticeTexture(gl, engine.lattice);
        t.engChunk = createEngineChunkTexture(gl, engine);
        t.engTable = createFloatTableTexture(gl, buildEngineTable(seed));
        t.sinHash = createR32FTexture(gl, buildSinHashAndGrids(seed));
        this.engineChunkModes = engine.chunk;
        this.engineChunkWidth = engine.width;
        this.surfacePhase = surfaceNoisePhase(seed);
      }
      // Native GLES exposes getError() and returns zero on success. Its
      // minimal canvas adapter does not define the WebGL NO_ERROR constant.
      if (Object.values(t).some(texture => !texture) || gl.getError() !== 0)
        throw Error('Failed to upload terrain textures');
      this.mapWidth = width;
      this.centerPx = 512 * getWorldCenter(isNGP, gameMode);
      this.worldSizeX = isNGP || gameMode === 'nightmare' ? 64 * 512 - 8 : 70 * 512;
      this.sourceKey = key;
      this.source = { layers, biomes: biomeData, config: generatorConfig, atlas };
      this.lutKey = lutKey;
      this.resources = resources;
      this.stats = resources.stats;
      this.buildMs = performance.now() - start;
      return true;
    } catch (error) {
      this.invalidate();
      this.failed = error instanceof Error ? error.message : String(error);
      return false;
    }
  }

  /** Shared owners detach their own handles before invalidation. Keep the
   * program across seeds and cancel every outstanding pack-buffer read. */
  invalidate() {
    for (const cancel of this.pending) cancel();
    if (this.gl && !this.contextLost && this.textures) deleteTerrainTextures(this.gl, this.textures);
    this.textures = this.resources = this.sourceKey = this.failed = null;
    this.source = this.lutKey = undefined;
    this.engineChunkModes = null;
    this.engineChunkWidth = this.surfacePhase = 0;
    this.stats = undefined;
  }

  private begin(width: number, height: number, zoom: number, edge: boolean, material: boolean, engine: boolean) {
    const gl = this.gl, u = this.uniforms, t = this.textures!, program = this.program!;
    gl.useProgram(program);
    // Other passes reuse these texture units. Sampler assignments, however,
    // belong to the program and need only be issued after a new link.
    for (let i = 0; i < samplers.length; i++) {
      const [name, key, fallback] = (u.u_retryTex && i === 1)
        ? ['u_retryTex', 'retry', 'palette'] as const : samplers[i];
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t[key] ?? t[fallback]);
      if (this.assigned !== program) gl.uniform1i(u[name], i);
    }
    this.assigned = program;
    gl.uniform2f(u.u_screenSize, width, height);
    gl.uniform1f(u.u_invZoom, 1 / zoom);
    gl.uniform1i(u.u_mapWidth, this.mapWidth);
    gl.uniform1i(u.u_worldWidth, this.mapWidth * 512);
    gl.uniform1i(u.u_centerPx, this.centerPx);
    gl.uniform1i(u.u_baseY, -WORLD_TOP);
    gl.uniform1i(u.u_maxRow, WORLD_HEIGHT / 512 - 1);
    gl.uniform1i(u.u_worldSizeX, this.worldSizeX);
    gl.uniform1i(u.u_edgeNoise, Number(edge));
    gl.uniform1i(u.u_matDetail, Number(!!(material && t.matAtlas && t.matMeta && t.palMat && t.fgMat)));
    gl.uniform1i(u.u_engineTerrain, Number(engine && this.engineReady));
    gl.uniform1f(u.u_surfacePhase, this.surfacePhase);
  }

  /** The sparse domain is a performance optimization. The ordinary program
   * can still sample every original texture after an unsupported request. */
  useRegularTerrain() {
    const { gl, program, uniforms } = this;
    if (!program || !uniforms.u_retryTex) return;
    const plane = gl.getUniform(program, uniforms.u_verticalPlane!);
    const row = gl.getUniform(program, uniforms.u_liquidRow!);
    const regular = link(gl);
    this.program = regular.program;
    this.uniforms = regular.uniforms;
    gl.useProgram(regular.program);
    gl.uniform1i(regular.uniforms.u_verticalPlane, plane);
    gl.uniform1i(regular.uniforms.u_liquidRow, row);
    gl.deleteProgram(program);
  }

  ensureTerrainSpan(x: number, length: number) {
    // Include a conservative float32 camera rounding margin.
    const limit = this.mapWidth * 1280 - 8;
    if (this.uniforms.u_retryTex && !(x >= -limit && x + length < limit)) this.useRegularTerrain();
  }

  render(view: View) {
    const { width, height, camX, camY, camZ, target } = view;
    if (!this.ready || width <= 0 || height <= 0 || !(camZ > 0)) return null;
    const { gl, canvas } = this;
    if (!target && (canvas.width !== width || canvas.height !== height)) {
      canvas.width = width;
      canvas.height = height;
    }
    // Preserve operation order and split the parent origin before float32
    // conversion. A crop changes gl_FragCoord, never the camera or zoom.
    const x = camX - ((view.sampleWidth ?? width) / 2) / camZ - this.centerPx + view.pw * 512 * this.mapWidth;
    const y = camY - ((view.sampleHeight ?? height) / 2) / camZ + WORLD_TOP + view.pwVertical * WORLD_HEIGHT;
    if (this.uniforms.u_retryTex) this.ensureTerrainSpan(x + (view.sampleOffsetX ?? 0) / camZ, width / camZ);
    const u = this.uniforms;
    const ix = Math.floor(x), iy = Math.floor(y), vx = target?.x ?? 0, vy = target?.y ?? 0;
    if (target) gl.viewport(vx, vy, width, height);
    if (!target) { gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); }
    this.begin(width, height, camZ, !!view.edgeNoise, !!view.materialTextures, !!view.engineTerrain);
    gl.uniform2i(u.u_originInt, ix, iy);
    gl.uniform2f(u.u_originFrac, x - ix, y - iy);
    gl.uniform2i(u.u_vpOrigin, vx - (view.sampleOffsetX ?? 0), vy + (view.sampleOffsetY ?? 0));
    gl.uniform1i(u.u_materialIdOut, 0);
    if (target) target.draw();
    else drawTerrainRect(gl, u.u_pointRect, vx, vy, width, height);
    return canvas;
  }

  resolveMaterialTiles(rects: readonly LiquidMaterialRect[]) {
    if (!this.engineReady) return Promise.resolve(null);
    const { gl, uniforms: u, program } = this;
    const current = () => this.program === program && this.engineReady;
    let active = false;
    try {
      return readTerrainMaterials(gl, rects, (rect, vx, vy, index) => {
        if (!index) {
          this.begin(rect.w, rect.h, 1, true, false, true);
          gl.uniform2f(u.u_originFrac, 0, 0);
          gl.uniform1i(u.u_materialIdOut, 1);
          active = true;
        }
        gl.uniform2i(u.u_vpOrigin, vx, vy);
        gl.uniform2i(u.u_originInt, rect.x0, rect.y0);
        drawTerrainRect(gl, u.u_pointRect, vx, vy, rect.w, rect.h);
      }, current, this.pending);
    } finally {
      if (active) {
        gl.uniform1i(u.u_materialIdOut, 0);
        gl.uniform2i(u.u_vpOrigin, 0, 0);
      }
    }
  }
}
