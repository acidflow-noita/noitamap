import { cachedTerrainUpload, terrainAtlasLimit, type TerrainGridReady } from "./terrain-upload-cache";
import { compileMaterialGrid, type MaterialTables } from './compiled-material-grid';
import * as latticeTables from 'noita-telescope-full-pixels/engine_resolve/lattice_builder.js';
import { buildTerrainResources, buildChunkIndirection, BIOME_MAP_HEIGHT } from "./terrain-resources";
import {
  buildChunkTextures,
  buildNoiseTable512,
  repeatChunkRow,
} from "./terrain-chunks";
import {
  buildEngineResources,
  buildEngineTable,
  buildPlaneEngineChunks,
  buildSinHashAndGrids,
  surfaceNoisePhase,
} from "./terrain-engine";
import { buildMatColorTable } from "./terrain-material-table";
import { uploadMaterialLight } from "./terrain-material-light";
import {
  buildFillMaterialTable,
  buildPaletteMaterialTable,
  getMaterialAtlas,
  initMaterialAtlas,
} from "./terrain-material-atlas";
import {
  createChunkTexture,
  createCoverageLatticeTexture,
  createMaterialLatticeTexture,
  createEngineChunkTexture,
  createFillMaterialTexture,
  createFloatTableTexture,
  createForegroundTexture,
  createIndirectionTexture,
  createMaterialAtlasTexture,
  createMaterialMetaTexture,
  createNoiseTexture,
  createPaletteMaterialTexture,
  createPaletteTexture,
  createR32FTexture,
  createRegionAtlasTexture,
  createRegionMetaTexture,
  maxTextureSize,
} from "./terrain-textures";
import {
  getWorldCenter,
  getWorldSize,
} from "noita-telescope-full-pixels/utils.js";
import { prewarmTerrainShader } from "./terrain-shader-prewarm";
import { checkTerrainArithmetic } from "./terrain-retry-witness";
import { retryPlan, bakeTerrainRetries, stackedEdgeChunk } from "./terrain-retry-field";
import { setTerrainPlane } from "./instant-terrain-plane";
import type { VerticalPlane } from "./terrain-policy";
import { createPlaneOwnership } from './terrain-policy';
import { bottomElevatorColumns, elevatorInteriorCells, ELEVATOR_AIR_FLAG } from './terrain-elevator';
import { flagWaterShores } from './water-shore';
import { findLiquidSurfaces, liquidSpawnLayer, loadLiquidMaterialIds } from './liquid-surfaces';
import { packLiquidSurfaces } from './gpu-liquid-surfaces';
import { materialPreview } from '../liquids/simulation/mode';
import { PREVIEW_ROWS } from '../liquids/simulation/pages';
import { insertPlantRows } from './plant-table';
import { CEILING_PLANT_ID } from './pyramid-plants';
import { earlyPlantScan, terrainPlants } from './terrain-plants';

export { buildPlaneEngineChunks, initMaterialAtlas };

/** CPU preparation is transferable; interactive GPU presentation can upload it
 * on the UI context without running the lattice/atlas builders on that thread. */
export async function buildSharedTerrainUpload(layers: any[], biomeData: any, opts: any, limit: number) {
  return cachedTerrainUpload(opts.worldCacheKey, limit, onLattice =>
    prepareTerrainUpload(layers, biomeData, opts, limit, onLattice), opts.terrainLookup, opts.cave, opts.indexed, opts.publishGrid);
}

export type TerrainUpload = Awaited<ReturnType<typeof prepareTerrainUpload>>;

async function prepareTerrainUpload(layers: any[], biomeData: any, opts: any, limit: number,
  onLattice?: TerrainGridReady) {
  const liquidIds: Set<number> = opts.liquidMaterialIds
    ? new Set(opts.liquidMaterialIds) : await loadLiquidMaterialIds();
  const isNGP = opts.isNGP ?? false, gameMode = opts.gameMode ?? 'normal';
  const width = getWorldSize(isNGP, gameMode);
  const tables = latticeTables as MaterialTables;
  const terrainLayers = layers.map(layer => {
    const color = (opts.generatorConfig?.[layer.biomeName]?.color ?? 0) & 0xffffff;
    return liquidSpawnLayer(layer, tables.COLOR_TO_ID, tables.SPAWN_BY_BIOME.get(color) ?? tables.ALL_SPAWN, liquidIds);
  });
  const compile = onLattice && !isNGP && gameMode === 'normal' && biomeData.pixels.length === width * BIOME_MAP_HEIGHT;
  const early = compile ? earlyPlantScan(opts.seed ?? 0, biomeData.pixels, opts.parallelPlants) : undefined;
  const native = compile
    ? compileMaterialGrid(terrainLayers, opts.generatorConfig ?? {}, width, BIOME_MAP_HEIGHT,
        tables, undefined, early, liquidIds, opts.borrowGrid ? 'borrowed' : 'owned')
    : undefined;
  const engine = native
    ? { lattice: native.lattice, chunk: buildPlaneEngineChunks(biomeData.pixels, native.lattice.chunkCovered),
        width, height: BIOME_MAP_HEIGHT }
    : buildEngineResources(terrainLayers, biomeData, opts.generatorConfig ?? {}, width);
  onLattice?.(engine.lattice, native?.upload);
  // Only a successful sparse compile can reuse its early samples.
  const scanPlants = () => terrainPlants(opts.seed ?? 0, width, gameMode, isNGP, biomeData, engine.lattice,
    opts.parallelPlants, native ? early?.started : undefined);
  // Early helpers already own their sample windows. Attach retries that
  // read the borrowed grid only once atlas and liquid setup has succeeded.
  const plants = native && opts.borrowGrid ? undefined : scanPlants();
  if (plants && !Array.isArray(plants)) void plants.catch(() => {});
  const resources = buildTerrainResources(layers, biomeData, { isNGP, gameMode, maxTextureSize: terrainAtlasLimit(limit), lut: opts.lut });
  const elevatorColumns = bottomElevatorColumns(layers, biomeData.pixels, width);
  const owners = ([-1, 0, 1] as const).map(plane => {
    const pixels = plane === 0 ? biomeData.pixels : new Uint32Array(width * 48);
    if (plane !== 0) {
      const row = (plane < 0 ? 0 : 47) * width;
      for (let y = 0; y < 48; y++) pixels.set(biomeData.pixels.subarray(row, row + width), y * width);
    }
    return createPlaneOwnership(layers, biomeData.pixels, pixels,
      opts.generatorConfig ?? {}, width, biomeData.ngPlusWallCells, plane);
  });
  flagWaterShores(engine.chunk, owners[1]);
  const liquids = packLiquidSurfaces(buildEngineTable(opts.seed ?? 0),
    findLiquidSurfaces(engine.lattice, liquidIds, width, 0, native?.liquidRuns), owners.map(o => o.owners), width, limit);
  insertPlantRows(liquids, await (plants ?? scanPlants()), CEILING_PLANT_ID, limit);
  // The palette lookup closure is only used while building the atlas above.
  const { indexOf: _lookup, ...palette } = resources.palette;
  return { resources: { ...resources, palette }, engine, elevatorColumns, hellRims: owners[2].hellRims, liquids };
}

type PlaneResources = { textures: Record<string, any>; chunks: Uint16Array };

/** One context/program and one immutable source upload for all nine regions.
 * Only five map-sized textures vary by vertical plane. The shader still uses
 * absolute noise coordinates and the host's translated lattice address. */
export class SharedInstantTerrainResources {
  private textures = new Set<any>();
  // These three textures depend only on the immutable game data and
  // context. All ownership masks, palette mappings and grids are per seed.
  private fixed?: {
    gl: WebGL2RenderingContext; atlas: object; program: WebGLProgram;
    textures: { noise: WebGLTexture; matAtlas: WebGLTexture; matMeta: WebGLTexture };
  };
  private planes = new Map<VerticalPlane, PlaneResources>();
  private common: Record<string, any> | undefined;
  private plane: VerticalPlane = 0;
  private layers?: any[];
  private biomes?: any;
  private key?: string;
  private generatorConfig?: object;
  private epoch = 0;
  private pending?: Promise<boolean>;
  private builds = 0;
  private commonUploads = 0;
  private planeUploads = 0;
  materialLattice?: import("./world-material-sampler").SampledLattice;
  materialSource?: import('./seed-material-query').MaterialSource;
  private latticeBytes = 0;
  private liquidRow = 0;
  private liquidUniform: any;
  private liquidBytes = 0;
  constructor(readonly renderer: any) {
    // Taking over an already initialized renderer must release its previous
    // source textures too; shader-only prewarming normally leaves this empty.
    for (const texture of Object.values(renderer.textures ?? {}))
      if (texture) this.textures.add(texture);
  }

  get stats() {
    return {
      resourceBuilds: this.builds,
      commonTextureUploads: this.commonUploads,
      planeTextureUploads: this.planeUploads,
      planeCount: this.planes.size,
      latticeBytes: this.latticeBytes,
      liquidBytes: this.liquidBytes,
    };
  }

  ensureResources(
    layers: any[],
    biomeData: any,
    opts: any = {},
  ): Promise<boolean> {
    const key = JSON.stringify([
      opts.isNGP ?? false,
      opts.gameMode ?? "normal",
      opts.seed ?? 0,
      opts.lut,
    ]);
    if (
      this.layers === layers &&
      this.biomes === biomeData &&
      this.key === key &&
      this.generatorConfig === opts.generatorConfig &&
      this.pending &&
      !this.renderer.contextLost &&
      (this.planes.size === 0 || this.renderer.engineReady)
    )
      return this.pending;
    this.invalidate(true);
    this.layers = layers;
    this.biomes = biomeData;
    this.key = key;
    this.generatorConfig = opts.generatorConfig;
    const epoch = this.epoch;
    const current = () => {
      opts.checkCurrent?.();
      if (epoch !== this.epoch)
        throw new DOMException("Obsolete terrain resources", "AbortError");
      if (this.renderer.contextLost || this.renderer.gl?.isContextLost?.())
        throw new Error("Shared terrain context lost");
    };
    const ready = (async () => {
      current();
      await Promise.all([
        initMaterialAtlas(),
        prewarmTerrainShader(this.renderer),
      ]);
      current();
      const started = performance.now();
      const renderer = this.renderer,
        gl = renderer.gl;
      const isNGP = opts.isNGP ?? false,
        gameMode = opts.gameMode ?? "normal";
      const width = getWorldSize(isNGP, gameMode);
      const { resources, engine, elevatorColumns, hellRims, liquids: prepared } = opts.upload ?? await buildSharedTerrainUpload(layers, biomeData, opts, maxTextureSize(gl));
      // The solver and its fallback both start at the authored liquid level.
      // Only the explicit raw comparison should show noise-warped surfaces.
      const windowUniform = renderer.uniforms?.u_previewBounds;
      const showInitial = materialPreview === 'initial' && renderer.directTerrain;
      const liquids = showInitial ? { ...prepared, data: prepared.data.slice() } : prepared;
      if (liquids !== prepared) {
        const start = liquids.liquidRow * liquids.width * 4;
        for (let cell = 0; cell < width * BIOME_MAP_HEIGHT; cell++) {
          liquids.data[start + cell * 4 + 1] = 0;
          liquids.data[start + cell * 4 + 3] = 0;
        }
      }
      const metaRows = windowUniform ? PREVIEW_ROWS : 2;
      current();
      if (windowUniform) {
        gl.useProgram(renderer.program);
        gl.uniform4i(windowUniform, 0, 0, 0, 0);
      }
      this.liquidUniform = gl.getUniformLocation(renderer.program, 'u_liquidRow');
      if (this.liquidUniform === null || this.liquidUniform === -1)
        throw new Error('Liquid-surface shader is unavailable');
      this.liquidRow = liquids.liquidRow;
      this.liquidBytes = liquids.bytes;
      const atlas = getMaterialAtlas();
      if (!atlas) throw new Error("Shared terrain material atlas unavailable");
      const own = (texture: any) => {
        if (!texture)
          throw new Error("Shared terrain texture allocation failed");
        this.textures.add(texture);
        return texture;
      };
      const reuseFixed = this.fixed && this.fixed.gl === gl && this.fixed.program === renderer.program &&
        this.fixed.atlas === atlas;
      if (!reuseFixed) {
        if (this.fixed) {
          for (const texture of Object.values(this.fixed.textures)) {
            this.fixed.gl.deleteTexture(texture);
            this.textures.delete(texture);
          }
        }
        const colors = buildMatColorTable(atlas);
        const noise = own(createNoiseTexture(gl, buildNoiseTable512()));
        const matAtlas = own(createMaterialAtlasTexture(gl, atlas));
        if (windowUniform) uploadMaterialLight(gl, matAtlas, atlas, colors.data);
        this.fixed = { gl, atlas, program: renderer.program, textures: {
          noise, matAtlas,
          matMeta: own(createMaterialMetaTexture(gl, atlas, colors, metaRows)),
        } };
      }
      const pairs = opts.upload?.pairs;
      const { GW, GH } = engine.lattice;
      const packedSize = renderer.uniforms?.u_packedSize;
      const pack = packedSize ? (await import('./packed-terrain')).uploadPackedCells : undefined;
      if (pack) {
        current();
        gl.useProgram(renderer.program);
        gl.uniform3i(packedSize, GW, GH, resources.atlas.width);
      }
      // Several large texture uploads can otherwise consume the same task as
      // the cache reply and input events. Each group binds its own textures.
      // Check the generation again before issuing any more GL commands.
      const afterMaterials = opts.uploadCheckpoint?.();
      if (afterMaterials) { await afterMaterials; current(); }
      const region = {
        atlas: own(pack ? pack(gl, resources.atlas.data, resources.atlas.width, resources.atlas.height)
          : createRegionAtlasTexture(gl, resources.atlas)),
        regionMeta: own(createRegionMetaTexture(gl, resources.regions)),
        palette: own(createPaletteTexture(gl, resources.paletteLUT)),
        ...this.fixed!.textures,
        palMat: own(
          createPaletteMaterialTexture(
            gl,
            buildPaletteMaterialTable(atlas, resources.palette),
          ),
        ),
        cov: own(pairs ? createR32FTexture(gl, pairs) : pack ? pack(gl, engine.lattice.cov, GW, GH)
          : createCoverageLatticeTexture(gl, engine.lattice)),
      };
      const afterAtlas = opts.uploadCheckpoint?.();
      if (afterAtlas) { await afterAtlas; current(); }
      this.common = {
        ...region,
        latMat: own(pack ? pack(gl, pairs?.indices ?? engine.lattice.mat, GW, GH) : pairs?.indices instanceof Uint8Array
          ? createRegionAtlasTexture(gl, { width: GW, height: GH, data: pairs.indices })
          : createMaterialLatticeTexture(gl, pairs ? { GW, GH, mat: pairs.indices } : engine.lattice)),
        engTable: own(
          createFloatTableTexture(gl, liquids),
        ),
        sinHash: own(
          createR32FTexture(gl, opts.upload?.sinHash ?? buildSinHashAndGrids(opts.seed ?? 0)),
        ),
      };
      this.commonUploads += Object.keys(this.common).length - (reuseFixed ? 3 : 0);
      if (opts.worldCacheKey) this.materialLattice = engine.lattice;
      if (pack && windowUniform) this.materialSource = {
        seed: opts.seed, worldSize: width, biomeData, grid: engine.lattice, table: liquids, planes: this.planes,
      };
      this.latticeBytes = engine.lattice.pairs
        ? engine.lattice.pairs.indices.byteLength + engine.lattice.pairs.data.byteLength : GW * GH * 6;
      const base = buildChunkTextures(biomeData, width);
      const fills = buildFillMaterialTable(atlas, biomeData, width);
      for (const plane of [0, -1, 1] as VerticalPlane[]) {
        const row = plane < 0 ? 0 : BIOME_MAP_HEIGHT - 1;
        const map = plane === 0 ? biomeData : { pixels: repeatChunkRow(biomeData.pixels, row) };
        const legacy = plane === 0 ? base : {
          width, height: BIOME_MAP_HEIGHT,
          chunk: repeatChunkRow(base.chunk, row), fg: repeatChunkRow(base.fg, row),
        };
        let covered = engine.lattice.chunkCovered;
        if (plane === 1 && hellRims?.length) {
          covered = covered.slice();
          for (const i of hellRims) covered[i] = 1;
        }
        const chunks =
          plane === 0
            ? engine.chunk
            : buildPlaneEngineChunks(map.pixels, covered);
        if (plane === 1)
          for (const i of elevatorInteriorCells(elevatorColumns, width)) chunks[i] |= ELEVATOR_AIR_FLAG;
        const indirection =
          plane === 0
            ? resources.indirection
            : buildChunkIndirection(map, layers, resources.regions, {
                isNGP,
                gameMode,
              });
        const textures = {
          indirection: own(createIndirectionTexture(gl, indirection)),
          chunk: own(createChunkTexture(gl, renderer.uniforms?.u_retryTex
            ? stackedEdgeChunk(legacy.chunk, legacy.fg, width, plane, chunks)
            : legacy)),
          fg: own(createForegroundTexture(gl, legacy)),
          fgMat: own(
            createFillMaterialTexture(
              gl,
              plane === 0 ? fills : repeatChunkRow(fills, row),
              width,
            ),
          ),
          engChunk: own(createEngineChunkTexture(gl, { chunk: chunks, width, height: BIOME_MAP_HEIGHT })),
        };
        this.planeUploads += Object.keys(textures).length;
        this.planes.set(plane, {
          textures: { ...this.common, ...textures },
          chunks,
        });
      }
      renderer.resources = resources;
      renderer.mapWidth = width;
      renderer.centerPx = 512 * getWorldCenter(isNGP, gameMode);
      renderer.worldSizeX =
        isNGP || gameMode === "nightmare" ? 64 * 512 - 8 : 70 * 512;
      renderer.surfacePhase = surfaceNoisePhase(opts.seed ?? 0);
      renderer.stats = resources.stats;
      renderer.failed = null;
      this.setPlane(0);
      if (!renderer.engineReady || gl.getError())
        throw new Error("Shared terrain resources unavailable");
      if (renderer.uniforms?.u_retryTex) {
        try {
          if (renderer.centerPx !== width * 256 || BIOME_MAP_HEIGHT !== 48) throw Error('Unsupported map geometry');
          const field = retryPlan({ columns: width, chunks: engine.chunk, table: liquids.data,
            tableWidth: liquids.width, liquidRow: liquids.liquidRow, maxSize: maxTextureSize(gl) });
          checkTerrainArithmetic(renderer);
          const retry = own(bakeTerrainRetries({
            field, renderer, activate: plane => { this.setPlane(plane); return renderer.textures; },
          }));
          for (const layer of this.planes.values()) layer.textures.retry = retry;
          this.commonUploads++;
        } catch {
          current();
          // Setup may abort before its own error check (e.g. an incomplete
          // renderbuffer after allocation failure). The original textures
          // passed getError() above. Keep their fallback check separate.
          for (let i = 0; i < 8 && gl.getError(); i++) {
            if (gl.isContextLost()) throw Error("Shared terrain context lost");
          }
          renderer.useRegularTerrain();
          this.liquidUniform = renderer.uniforms.u_liquidRow;
        }
        this.setPlane(0);
        if (!renderer.engineReady || gl.getError()) throw Error('Terrain support initialization failed');
      }
      renderer.buildMs = performance.now() - started;
      this.builds++;
      return true;
    })().catch((error) => {
      if (epoch === this.epoch) this.invalidate();
      throw error;
    });
    this.pending = ready;
    return ready;
  }

  setPlane(plane: VerticalPlane): void {
    const resources = this.planes.get(plane);
    if (!resources || !this.common)
      throw new Error("Shared terrain plane is not prepared");
    if (this.renderer.contextLost || this.renderer.gl?.isContextLost?.())
      throw new Error("Shared terrain context lost");
    this.plane = plane;
    this.renderer.textures = resources.textures;
    this.renderer.engineChunkModes = resources.chunks;
    this.renderer.engineChunkWidth = this.renderer.mapWidth;
    setTerrainPlane(this.renderer, plane);
    this.renderer.gl.uniform1i(this.renderer.uniforms?.u_liquidRow ?? this.liquidUniform, this.liquidRow);
  }

  render(view: any) {
    // Selection and the actual draw are synchronous; another queued request
    // cannot change this plane between binding and submission.
    this.setPlane(this.plane);
    return this.renderer.render(view);
  }

  invalidate(keepFixed = false): void {
    this.epoch++;
    if (!keepFixed || this.renderer.contextLost || this.renderer.gl !== this.fixed?.gl ||
        this.renderer.program !== this.fixed?.program) this.fixed = undefined;
    const keep = new Set(this.fixed ? Object.values(this.fixed.textures) : []);
    for (const texture of this.textures) if (!keep.has(texture)) this.renderer.gl?.deleteTexture(texture);
    this.textures = keep;
    this.common = undefined;
    this.planes.clear();
    this.materialLattice = undefined;
    this.materialSource = undefined;
    this.latticeBytes = 0;
    this.liquidRow = this.liquidBytes = 0;
    this.liquidUniform = undefined;
    this.generatorConfig = undefined;
    this.layers = this.biomes = this.key = this.pending = undefined;
    // Upstream owns its framebuffer and remaining state, but must not delete
    // the selected plane/common texture handles a second time.
    this.renderer.textures = null;
    this.renderer.invalidate();
  }
}
