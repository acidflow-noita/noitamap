/** Scene rules adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm.
 * MIT license in ../wands/LICENSE.txt. */
import { scanSceneSpawns } from '../../telescope/pixel-scene-spawns';
import { makeBlackTransparent } from '../tile-colors';
import { sceneFolder, type SceneIndex } from './keys';
import type { SceneInfo } from './selection';

type Image = { width: number; height: number; data: Uint8Array };
type Job = { key: string; biome: string; name: string; dir: string };
type Meta = {
  width: number; height: number; hasAir: boolean; hasBiomeFill: boolean;
  spawns: number[]; artMask?: number[];
};
export type ArchiveEntry = SceneInfo & {
  key: string; name: string; biome: string; dir?: string; loadGen?: number;
  imgElement: Uint8Array | null; variants: Record<string, Uint8Array>;
  skipEdgeTextures?: boolean; artMask?: Uint8Array | null; artName?: string | null;
  visualArt?: Image | null; backgroundArt?: string | null;
};
export type SceneData = Record<string, ArchiveEntry>;
export type SpawnData = Record<string, ReturnType<typeof scanSceneSpawns>>;
type Catalog = Record<string, Record<string, readonly { name: string; dir?: string }[] | undefined>>;
type Source = {
  catalog: Catalog;
  key: SceneIndex;
  tables: Record<string, readonly { color: number }[]>;
  settings: Record<string, unknown>;
  read: (path: string, options: { bitmap: boolean }) => Promise<Image>;
};
type Artwork = {
  visual: (dir: string, name: string) => string | null;
  backgrounds: Record<string, string>;
  skipEdges: ReadonlySet<string>;
  metadata: () => Promise<{ scenes: Record<string, Meta> }>;
};

// All byte counts are bounded by the same limit used by the map painter.
function checkDimensions(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || width > 4096 ||
      height <= 0 || height > 4096 || width * height > 8_388_608) throw Error('Invalid scene dimensions');
}

export function sceneMask(length: number, runs: readonly number[]) {
  if (!Number.isInteger(length) || length <= 0 || length > 8_388_608 ||
      !Array.isArray(runs) || runs.length > length + 1) throw Error('Invalid scene coverage');
  const mask = new Uint8Array((length + 7) >>> 3);
  let pos = 0;
  for (let i = 0; i < runs.length; i++) {
    const n = runs[i], end = pos + n;
    if (!Number.isInteger(n) || n < 0 || end > length) throw Error('Invalid scene coverage run');
    if (i & 1) {
      // Aligned interiors can be filled eight cells at a time.
      for (; pos < end && (pos & 7); pos++) mask[pos >> 3] |= 128 >> (pos & 7);
      if (end - pos >= 8) {
        mask.fill(255, pos >> 3, end >> 3);
        pos = (end >> 3) << 3;
      }
      for (; pos < end; pos++) mask[pos >> 3] |= 128 >> (pos & 7);
    }
    pos = end;
  }
  if (pos !== length) throw Error('Incomplete scene coverage');
  return mask;
}

function parseMeta(job: Job, meta: Meta) {
  const { width, height, spawns, artMask } = meta;
  checkDimensions(width, height);
  if (!Array.isArray(spawns) || spawns.length % 3 || spawns.length > width * height * 3 ||
      typeof meta.hasAir !== 'boolean' || typeof meta.hasBiomeFill !== 'boolean') throw Error('Invalid scene metadata');
  const points: SpawnData[string] = [];
  for (let i = 0; i < spawns.length; i += 3) {
    const x = spawns[i], y = spawns[i + 1], spawnFunctionIndex = spawns[i + 2];
    if (!Number.isInteger(x) || x < 0 || x >= width || !Number.isInteger(y) || y < 0 || y >= height ||
        !Number.isSafeInteger(spawnFunctionIndex) || spawnFunctionIndex < 0) throw Error('Invalid scene spawn');
    points.push({ sourceBiome: job.biome, x, y, spawnFunctionIndex });
  }
  return { points, mask: artMask ? sceneMask(width * height, artMask) : null };
}

function fromAlpha(width: number, height: number, image: Image) {
  const mask = new Uint8Array((width * height + 7) >>> 3);
  for (let y = 0; y < Math.min(image.height, height); y++) {
    let i = y * image.width * 4 + 3, p = y * width;
    for (let x = 0; x < Math.min(width, image.width); x++, i += 4, p++) {
      if (image.data[i] >= 128) mask[p >> 3] |= 128 >> (p & 7);
    }
  }
  return mask;
}

function classify(data: Uint8Array) {
  let hasAir = false, hasBiomeFill = false;
  for (let i = 0; i < data.length && !(hasAir && hasBiomeFill); i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    if (!r && !g && b === 66) hasAir = true;
    else if (r === g && g === b && r) hasBiomeFill = true;
  }
  return { hasAir, hasBiomeFill };
}

function fullRecord(job: Job, info: Pick<Meta, 'width' | 'height' | 'hasAir' | 'hasBiomeFill'>,
  art: Artwork, points: SpawnData[string], mask: Uint8Array | null, img: Uint8Array | null, visual: Image | null) {
  const { key, biome, name, dir } = job;
  const path = dir + '/' + name;
  const record: ArchiveEntry = { key, biome, name, dir, loadGen: 0, imgElement: img, width: info.width,
    height: info.height, isCosmetic: !points.length, hasAir: info.hasAir, hasBiomeFill: info.hasBiomeFill,
    skipEdgeTextures: art.skipEdges.has(path), visualArt: visual, artName: mask ? art.visual(dir, name) : null,
    artMask: mask, backgroundArt: art.backgrounds[path] ?? null, variants: {} };
  return { record, points };
}

async function image(source: Source, dir: string, name: string): Promise<Image> {
  if (!/^[a-zA-Z0-9_-]+$/.test(dir) || !/^[a-zA-Z0-9_-]+$/.test(name)) throw Error('Invalid scene name');
  const { data, width, height } = await source.read('../data/pixel_scenes/' + dir + '/' + name + '.png', { bitmap: false });
  checkDimensions(width, height);
  if (data.byteLength !== width * height * 4) throw Error('Invalid scene image size');
  return { data, width, height };
}

function scan(source: Source, input: Image, biome: string) {
  makeBlackTransparent(input.data);
  return scanSceneSpawns(input, biome, source.tables[biome], !!source.settings.clearSpawnPixels);
}

async function decode(job: Job, source: Source, art?: Artwork) {
  const { key, biome, name, dir } = job;
  const input = await image(source, dir, name);
  const { width, height, data } = input;
  const points = scan(source, input, biome);
  if (!art) {
    const record = { key, biome, name, imgElement: data, width, height, isCosmetic: !points.length, variants: {} };
    return { record, points };
  }
  const visual = art.visual(dir, name);
  const layer = visual ? await image(source, dir, visual).catch(() => null) : null;
  return fullRecord(job, { width, height, ...classify(data) }, art, points,
    layer && fromAlpha(width, height, layer), data, layer);
}

/** Normally only the build uses these readers. Archive recovery is bounded,
 * and publishes records in authored order regardless of decode completion. */
export async function loadArchive(source: Source, data: SceneData, spawns: SpawnData, art?: Artwork) {
  const jobs: Job[] = [];
  const queued = new Set(Object.keys(data));
  for (const [biome, groups] of Object.entries(source.catalog)) {
    for (const list of Object.values(groups)) for (const { name, dir } of list ?? []) {
      if (!name) continue;
      const key = source.key(biome, name);
      if (queued.has(key)) continue;
      queued.add(key);
      jobs.push({ key, biome, name, dir: dir ?? sceneFolder(biome) });
    }
  }
  if (!jobs.length) return;
  const meta = art ? await art.metadata().catch(() => null) : null;
  const results = new Array<ReturnType<typeof fullRecord>>(jobs.length);
  const missing: number[] = [];
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i];
    const info = meta?.scenes?.[job.key];
    if (art && info) {
      try {
        const { points, mask } = parseMeta(job, info);
        results[i] = fullRecord(job, info, art, points, mask, null, null);
        continue;
      } catch {
        // A malformed or stale record must be recovered from the original PNG.
      }
    }
    missing.push(i);
  }
  let next = 0;
  async function worker() {
    while (next < missing.length) {
      const index = missing[next++];
      results[index] = await decode(jobs[index], source, art);
    }
  }
  await Promise.all(Array.from({ length: Math.min(12, missing.length) }, worker));
  for (const { record, points } of results) {
    data[record.key] = record;
    spawns[record.key] = points;
  }
}

const materialLoads = new WeakMap<ArchiveEntry, Promise<void>>();
const visualLoads = new WeakMap<ArchiveEntry, Promise<void>>();

function once(cache: typeof materialLoads, entry: ArchiveEntry, load: () => Promise<void>) {
  let promise = cache.get(entry);
  if (!promise) {
    promise = load().finally(() => cache.delete(entry));
    cache.set(entry, promise);
  }
  return promise;
}

/** Share in-flight reads, even if one caller requests materials alone. */
export async function ensurePixels(source: Source, entry: ArchiveEntry | null, { art = true } = {}) {
  if (!entry) return;
  const dir = entry.dir ?? sceneFolder(entry.biome);
  const materials = !ArrayBuffer.isView(entry.imgElement) && once(materialLoads, entry, async () => {
    const input = await image(source, dir, entry.name);
    if (input.width !== entry.width || input.height !== entry.height) throw Error('Stale scene dimensions');
    makeBlackTransparent(input.data);
    if (source.settings.clearSpawnPixels) scanSceneSpawns(input, entry.biome, source.tables[entry.biome], true);
    entry.imgElement = input.data;
  });
  const name = entry.artName;
  const visual = art && name && !entry.visualArt && once(visualLoads, entry, async () => {
    entry.visualArt = await image(source, dir, name).catch(() => null);
  });
  await Promise.all([materials, visual]);
}
