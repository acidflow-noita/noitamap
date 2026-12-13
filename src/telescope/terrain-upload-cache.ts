import { packCaves, unpackCaves, type SeedTexture } from './terrain-cave-cache';
import { decodeMaterialRuns, decodeTextureWords, encodeMaterialRuns, encodeTextureWords, materialPairTexture } from './terrain-upload-codec';
import { readWorldPart, saveWorldParts } from './prepared-world-cache';
import type { TerrainUpload } from './shared-instant-terrain';
import type { WorldMaterialLattice } from './world-material-sampler';

// lattice_builder.js assigns both planes inside the same claimed chunks.
// Boundaries truncate independently, so every fifth span gets 52 samples.
const sample = (chunk: number) => Math.trunc(chunk * 512 / 10);
type PackedLattice = Omit<WorldMaterialLattice, 'cov'> & { bits: Uint32Array };

function layout({ GW, GH, chunkCovered }: Omit<WorldMaterialLattice, 'cov' | 'mat'>, width: number, height: number) {
  if (!Number.isInteger(width) || width < 1 || width > 70 || !Number.isInteger(height) || height < 1 || height > 48 ||
      GW !== sample(width) || GH !== sample(height) || !(chunkCovered instanceof Uint8Array) ||
      chunkCovered.length !== width * height) return;
  const spans = [];
  let count = 0;
  for (let y = 0; y < height; y++) {
    const top = sample(y), end = sample(y + 1);
    for (let x = 0; x < width;) {
      const covered = chunkCovered[y * width + x];
      if (covered > 1) return;
      const start = sample(x);
      do { x++; } while (x < width && chunkCovered[y * width + x] === covered);
      const length = sample(x) - start;
      spans.push({ start: top * GW + start, end: end * GW + start, length, covered });
      if (covered) count += (end - top) * length;
    }
  }
  return { count, spans };
}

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

function validTexture(texture: { width: number; height: number } | undefined, limit: number) {
  return !!texture && Number.isInteger(texture.width) && Number.isInteger(texture.height) &&
    texture.width > 0 && texture.height > 0 && texture.width <= limit && texture.height <= limit;
}

function compactUpload(upload: TerrainUpload, limit: number, cave?: { seed: number; texture: SeedTexture }) {
  const { engine, resources, liquids } = upload;
  const atlas = resources?.atlas;
  if (!validUpload(upload) || !validTexture(atlas, limit) || !validTexture(liquids, limit) ||
      atlas.data.length !== atlas.width * atlas.height || liquids.data.length !== liquids.width * liquids.height * 4)
    return;
  const { GW, GH, chunkCovered, mat, cov } = engine.lattice;
  if (!layout(engine.lattice, engine.width, engine.height) || cov?.length !== GW * GH) return;
  const runs = encodeMaterialRuns(cov, mat);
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
function indexedGrid({ engine: { lattice } }: CompactUpload) {
  const { GW, GH, chunkCovered } = lattice;
  // A direct render can use the same palette on the GPU and at scene
  // edges. Retain the dense fallback if the optional allocation fails.
  try {
    const pairs = materialPairTexture(lattice, GW * GH, GW);
    if (pairs) return { GW, GH, chunkCovered, pairs };
  } catch { /* Retry with the ordinary material planes. */ }
}

function restoreUpload(upload: CompactUpload, limit: number, indexed: boolean, seed?: number): RestoredUpload | undefined {
  if (!validHeader(upload)) return;
  const { engine, resources, liquids } = upload;
  const atlas = resources?.atlas;
  if (!validTexture(atlas, limit) || !validTexture(liquids, limit) ||
      !layout(engine.lattice, engine.width, engine.height)) return;
  const { GW, GH, chunkCovered } = engine.lattice;
  const pixels = decodeTextureWords(atlas.data, atlas.width * atlas.height / 4);
  if (!pixels) return;
  const table = decodeTextureWords(liquids.data, liquids.width * liquids.height * 4);
  if (!table) return;
  const grid = indexed ? indexedGrid(upload) : undefined;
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

export async function cachedTerrainUpload(world: string | undefined, limit: number, build: () => Promise<TerrainUpload>,
  lookup: 'read' | 'miss' = 'read', cave?: { seed: number; texture: SeedTexture }, indexed = false): Promise<RestoredUpload> {
  if (!world || typeof indexedDB === 'undefined') return build();
  if (lookup === 'read') {
    const hit = await readTerrainUpload(world, limit, undefined, indexed);
    if (hit) return hit;
  }
  const upload = await build();
  const compact = compactUpload(upload, limit, cave);
  if (compact) {
    await saveWorldParts(world, runsVersion, new Map([[String(limit), compact]]), 'clone');
    // The builder still owns its original planes. Only send the palette
    // view over the worker boundary when the direct renderer accepts it.
    const lattice = indexed ? indexedGrid(compact) : undefined;
    return lattice ? { ...upload, engine: { ...upload.engine, lattice }, pairs: lattice.pairs } : upload;
  }
  const { engine } = upload;
  const lattice = packTerrainLattice(engine.lattice, engine.width, engine.height);
  const stored = lattice ? { ...upload, engine: { ...engine, lattice } } : upload;
  await saveWorldParts(world, lattice ? version : legacy, new Map([[String(limit), stored]]), 'clone');
  // The existing dense allocation goes straight to the GPU uploader.
  return upload;
}
