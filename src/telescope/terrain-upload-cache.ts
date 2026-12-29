import { packCaves, unpackCaves, type SeedTexture } from './terrain-cave-cache';
import { decodeMaterialRuns, decodeTextureWords, encodeMaterialRuns, encodeTextureWords, materialPairTexture } from './terrain-upload-codec';
import { readWorldPart, saveWorldParts } from './prepared-world-cache';
import { buildIndexedMaterialGrid, gridLayout as layout } from './material-grid';
import type { TerrainSamples } from './compiled-material-grid';
import type { TerrainUpload } from './shared-instant-terrain';
import type { WorldMaterialLattice } from './world-material-sampler';

type PackedLattice = Omit<WorldMaterialLattice, 'cov'> & { bits: Uint32Array };

function bits(cov: Float32Array) {
  return new Uint32Array(cov.buffer, cov.byteOffset, cov.length);
}

export function packTerrainLattice(grid: WorldMaterialLattice, width: number, height: number): PackedLattice | undefined {
  const { GW, GH, chunkCovered, cov, mat } = grid;
  const plan = layout(grid, width, height);
  if (!plan || plan.count === GW * GH || !(cov instanceof Float32Array) || cov.length !== GW * GH ||
      !(mat instanceof Uint16Array) || mat.length !== GW * GH) return;
  const raw = bits(cov), packed = new Uint32Array(plan.count), materials = new Uint16Array(plan.count);
  let offset = 0;
  for (const span of plan.spans) {
    for (let pos = span.start; pos < span.end; pos += GW) {
      const end = pos + span.length;
      if (span.covered) {
        packed.set(raw.subarray(pos, end), offset);
        materials.set(mat.subarray(pos, end), offset);
        offset += span.length;
      } else {
        // Detect even -0 and NaN payloads. A changed generator can always
        // store the dense format if an unclaimed cell contains data.
        for (let i = pos; i < end; i++) if (raw[i] | mat[i]) return;
      }
    }
  }
  return { GW, GH, chunkCovered, bits: packed, mat: materials };
}

export function unpackTerrainLattice(grid: PackedLattice, width: number, height: number): WorldMaterialLattice | undefined {
  const { GW, GH, chunkCovered } = grid;
  const plan = layout(grid, width, height);
  if (!plan || !(grid.bits instanceof Uint32Array) || grid.bits.length !== plan.count ||
      !(grid.mat instanceof Uint16Array) || grid.mat.length !== plan.count) return;
  const cov = new Float32Array(GW * GH), mat = new Uint16Array(GW * GH), raw = bits(cov);
  let offset = 0;
  for (const span of plan.spans) {
    if (!span.covered) continue;
    for (let pos = span.start; pos < span.end; pos += GW) {
      const end = offset + span.length;
      raw.set(grid.bits.subarray(offset, end), pos);
      mat.set(grid.mat.subarray(offset, end), pos);
      offset = end;
    }
  }
  return { GW, GH, chunkCovered, cov, mat };
}

const runsVersion = 'terrain/runs-v1/';
const version = 'terrain/claimed-v1/';
const legacy = 'terrain/';

function validHeader(value: TerrainUpload | CompactUpload | undefined) {
  const engine = value?.engine;
  return !!engine?.lattice && (engine.width === 64 || engine.width === 70) && engine.height === 48 &&
    engine.chunk instanceof Uint16Array && engine.chunk.length === engine.width * engine.height &&
    Array.isArray(value?.elevatorColumns) && Array.isArray(value?.hellRims);
}

function validUpload(value: TerrainUpload | undefined): value is TerrainUpload {
  return validHeader(value) && value?.resources?.atlas?.data instanceof Uint8Array &&
    value?.liquids?.data instanceof Float32Array;
}

// On small GPUs only the single-channel region atlas is laid out using
// four logical cells per physical texel. Keep the actual limit in cache keys.
export function terrainAtlasLimit(limit: number) {
  return limit >= 2048 && limit < 4096 ? 4096 : limit;
}

function validTexture(texture: { width: number; height: number } | undefined, limit: number) {
  return !!texture && Number.isInteger(texture.width) && Number.isInteger(texture.height) &&
    texture.width > 0 && texture.height > 0 && texture.width <= limit && texture.height <= limit;
}

function compactUpload(upload: TerrainUpload, limit: number, cave?: { seed: number; texture: SeedTexture },
  encoded?: ReturnType<typeof encodeMaterialRuns>) {
  const { engine, resources, liquids } = upload;
  const atlas = resources?.atlas;
  if (!validUpload(upload) || !validTexture(atlas, terrainAtlasLimit(limit)) || !validTexture(liquids, limit) ||
      atlas.data.length !== atlas.width * atlas.height || liquids.data.length !== liquids.width * liquids.height * 4)
    return;
  const { GW, GH, chunkCovered, mat, cov } = engine.lattice;
  if (!layout(engine.lattice, engine.width, engine.height) ||
      (engine.lattice.sparse ? !encoded : cov?.length !== GW * GH)) return;
  const runs = encoded ?? encodeMaterialRuns(cov, mat);
  if (!runs) return;
  const pixels = encodeTextureWords(atlas.data), table = encodeTextureWords(liquids.data);
  if (!pixels || !table) return;
  return {
    ...upload,
    ...(cave && { caves: packCaves(cave.seed, cave.texture) }),
    engine: { ...engine, lattice: { GW, GH, chunkCovered, ...runs } },
    resources: { ...resources, atlas: { ...atlas, data: pixels } },
    liquids: { ...liquids, data: table },
  };
}
type CompactUpload = NonNullable<ReturnType<typeof compactUpload>>;

type RestoredUpload = TerrainUpload & { sinHash?: SeedTexture; pairs?: ReturnType<typeof materialPairTexture> };
function indexedGrid(lattice: CompactUpload['engine']['lattice']) {
  const { GW, GH, chunkCovered } = lattice;
  // A direct render can use the same palette on the GPU and at scene
  // edges. Retain the dense fallback if the optional allocation fails.
  try {
    const pairs = materialPairTexture(lattice, GW * GH, GW);
    if (pairs) return { GW, GH, chunkCovered, pairs };
  } catch { /* Retry with the ordinary material planes. */ }
}
export type IndexedMaterialGrid = NonNullable<ReturnType<typeof indexedGrid>>;

function restoreUpload(upload: CompactUpload, limit: number, indexed: boolean, seed?: number): RestoredUpload | undefined {
  if (!validHeader(upload)) return;
  const { engine, resources, liquids } = upload;
  const atlas = resources?.atlas;
  if (!validTexture(atlas, terrainAtlasLimit(limit)) || !validTexture(liquids, limit) ||
      !layout(engine.lattice, engine.width, engine.height)) return;
  const { GW, GH, chunkCovered } = engine.lattice;
  const pixels = decodeTextureWords(atlas.data, atlas.width * atlas.height / 4);
  if (!pixels) return;
  const table = decodeTextureWords(liquids.data, liquids.width * liquids.height * 4);
  if (!table) return;
  const grid = indexed ? indexedGrid(engine.lattice) : undefined;
  const planes = grid ?? decodeMaterialRuns(engine.lattice, GW * GH);
  if (!planes) return;
  const { caves, ...rest } = upload;
  const sinHash = seed === undefined ? undefined : unpackCaves(seed, caves);
  return {
    ...rest, ...(sinHash && { sinHash }),
    ...(grid && { pairs: grid.pairs }),
    engine: { ...engine, lattice: grid ?? { GW, GH, ...planes, chunkCovered } },
    resources: { ...resources, atlas: { ...atlas, data: new Uint8Array(pixels.buffer) } },
    liquids: { ...liquids, data: new Float32Array(table.buffer) },
  };
}

/** The early worker restore and the build path must agree on cache formats.
 * Keep the legacy key readable without rewriting or duplicating old uploads. */
export async function readTerrainUpload(world: string, limit: number, seed?: number, indexed = false): Promise<RestoredUpload | undefined> {
  const compact = await readWorldPart<CompactUpload>(world, runsVersion + limit);
  if (compact) {
    const upload = restoreUpload(compact, limit, indexed, seed);
    if (upload) return upload;
  }
  const packed = await readWorldPart<TerrainUpload>(world, version + limit);
  if (validUpload(packed)) {
    const { width, height } = packed.engine;
    const lattice = unpackTerrainLattice(packed.engine.lattice, width, height);
    if (lattice) return { ...packed, engine: { ...packed.engine, lattice } };
  }
  const dense = await readWorldPart<TerrainUpload>(world, legacy + limit);
  if (!validUpload(dense)) return;
  const { lattice, width, height } = dense.engine;
  if (layout(lattice, width, height) && lattice.cov instanceof Float32Array && lattice.mat instanceof Uint16Array &&
      lattice.cov.length === lattice.GW * lattice.GH && lattice.mat.length === lattice.cov.length) return dense;
}

export type TerrainGridReady = (lattice: TerrainSamples, compiled?: ReturnType<typeof buildIndexedMaterialGrid>) => void;

/** The indexed upload normally travels separately. A storage or transfer
 * fallback may need the original dense representation instead. */
function denseUpload(upload: TerrainUpload): TerrainUpload {
  const lattice: TerrainSamples = upload.engine.lattice;
  if (!lattice.sparse) return upload;
  const { GW, GH, chunkCovered, sparse: { ranges } } = lattice;
  const cov = new Float32Array(GW * GH), mat = new Uint16Array(GW * GH);
  let from = 0;
  for (let i = 0; i < ranges.length; i += 2) {
    const end = from + ranges[i+1];
    cov.set(lattice.cov.subarray(from, end), ranges[i]);
    mat.set(lattice.mat.subarray(from, end), ranges[i]);
    from = end;
  }
  return { ...upload, engine: { ...upload.engine, lattice: { GW, GH, chunkCovered, cov, mat } } };
}

export async function cachedTerrainUpload(world: string | undefined, limit: number,
  build: (onLattice?: TerrainGridReady) => Promise<TerrainUpload>,
  lookup: 'read' | 'miss' = 'read', cave?: { seed: number; texture: SeedTexture }, indexed = false,
  publishGrid?: (grid: IndexedMaterialGrid) => void): Promise<RestoredUpload> {
  if (!world || typeof indexedDB === 'undefined') return build();
  if (lookup === 'read') {
    const hit = await readTerrainUpload(world, limit, undefined, indexed);
    if (hit) return hit;
  }
  // Edge workers can consume the indexed grid as soon as the Wang scan is
  // complete. Keep the CPU samples for plants and liquids and the lossless
  // runs for disk. The receiver owns the only copy of the indexed texture.
  let encoded: ReturnType<typeof encodeMaterialRuns>;
  let published = false;
  let upload = await build(indexed && publishGrid ? (lattice, compiled) => {
    const { GW, GH, chunkCovered, cov, mat } = lattice;
    const native = compiled ?? buildIndexedMaterialGrid(lattice);
    encoded = native?.encoded ?? encodeMaterialRuns(cov, mat);
    if (!encoded) return;
    const grid = native ? { GW, GH, chunkCovered, pairs: native.pairs } : indexedGrid({ GW, GH, chunkCovered, ...encoded });
    if (!grid) return;
    try {
      publishGrid(grid);
      published = true;
    } catch { /* A failed transfer leaves the ordinary upload path intact. */ }
  } : undefined);
  const compact = compactUpload(upload, limit, cave, encoded);
  if (compact) {
    await saveWorldParts(world, runsVersion, new Map([[String(limit), compact]]), 'clone');
    if (published) return upload;
    const lattice = indexed ? indexedGrid(compact.engine.lattice) : undefined;
    return lattice ? { ...upload, engine: { ...upload.engine, lattice }, pairs: lattice.pairs } : denseUpload(upload);
  }
  upload = denseUpload(upload);
  const { engine } = upload;
  const lattice = packTerrainLattice(engine.lattice, engine.width, engine.height);
  const stored = lattice ? { ...upload, engine: { ...engine, lattice } } : upload;
  await saveWorldParts(world, lattice ? version : legacy, new Map([[String(limit), stored]]), 'clone');
  // The existing dense allocation goes straight to the GPU uploader.
  return upload;
}
