import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readFile, unlink } from "node:fs/promises";
import { resolve } from "node:path";
import sharp from "sharp";
import { TILE, OVERLAP, levelSize, coreShape, corePath, saveCore, makeParent, writeOverlap } from "./terrain-pyramid.mjs";
import { createBakedWorldMetadata, readBakedWorldMetadata } from "./baked-world-metadata.mjs";

const pair = (x, y) => x + "," + y;
const coords = key => key.split(",").map(Number);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const mapFile = (world, level, x, y) => `${world}/map_files/${level}/${x}_${y}.webp`;

/** X is local to a Noita world, Y is absolute (including Heaven and Hell).
 * The 64-chunk modes have an extra, partial PW at each end of the capture. */
export function selectPatchChunks(scope, data, worlds, biomes) {
  const { worldSize, worldCenter, biomeDataH } = data.metadata;
  const first = worlds.reduce((min, w) => Math.min(min, w.minX / TILE), Infinity);
  const last = worlds.reduce((max, w) => Math.max(max, (w.minX + w.width) / TILE), -Infinity);
  const top = data.worldTop / TILE, bottom = top + data.height / TILE;
  const members = Array.from({ length: last - first }, (_, i) => Math.floor((first + i + worldCenter) / worldSize));
  const available = new Set(members);
  if (!scope || typeof scope !== "object" || Array.isArray(scope) ||
      Object.keys(scope).some(key => !["chunks", "biomes", "worlds", "halo"].includes(key))) throw Error("Invalid patch scope");
  const { chunks = [], biomes: names = [], worlds: pws = [...available], halo = names.length ? 1 : 0 } = scope;
  if (!Array.isArray(chunks) || !Array.isArray(names) || !(chunks.length || names.length) ||
      !Array.isArray(pws) || !pws.length || pws.some(pw => !available.has(pw)) ||
      !Number.isSafeInteger(halo) || halo < 0 || halo > Math.max(last - first, bottom - top)) throw Error("Invalid patch chunks, biomes, worlds or halo");
  const cells = new Set(), chosen = new Set(pws);
  for (const point of chunks) {
    if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isSafeInteger)) throw Error("Expected chunk [x,y]");
    const [x, y] = point;
    if (x < -worldCenter || x >= worldSize - worldCenter || y < top || y >= bottom) throw Error("Chunk outside bake extent: " + point);
    let found = false;
    for (const pw of chosen) {
      const at = x + pw * worldSize;
      if (at >= first && at < last) { cells.add(pair(at, y)); found = true; }
    }
    if (!found) throw Error("Chunk outside selected parallel-world coverage: " + point);
  }
  if (names.length) {
    const wanted = new Map(), seen = new Set();
    for (const name of names) {
      const matches = biomes.filter(b => b.xmlName === name);
      if (!matches.length) throw Error("Unknown biome: " + name);
      for (const b of matches) wanted.set(Number(b.color), name);
    }
    for (let y = top; y < bottom; y++) {
      const plane = data.planes[Math.floor((y - top) / biomeDataH) - 1];
      const row = (y - top) % biomeDataH;
      for (let x = first; x < last; x++) {
        const pw = members[x - first];
        if (!chosen.has(pw)) continue;
        const i = row * worldSize + x - pw * worldSize + worldCenter;
        for (const grid of [plane.biomeData, plane.sourceBiomeData]) {
          const name = grid && wanted.get(grid.pixels[i] & 0xffffff);
          if (name) { cells.add(pair(x, y)); seen.add(name); }
        }
      }
    }
    for (const name of names) if (!seen.has(name)) throw Error("Biome absent from selected worlds: " + name);
  }
  // Expand across a deployment seam too. Raster overlap inside each DZI is
  // handled separately at every zoom level and never counts as a terrain job.
  const expanded = new Set();
  for (const key of cells) {
    const [x, y] = coords(key);
    for (let cy = Math.max(top, y - halo); cy <= Math.min(bottom - 1, y + halo); cy++)
      for (let cx = Math.max(first, x - halo); cx <= Math.min(last - 1, x + halo); cx++) expanded.add(pair(cx, cy));
  }
  return worlds.map(span => ({ ...span, leaves: [...expanded].map(coords)
    .filter(([x]) => x * TILE >= span.minX && x * TILE < span.minX + span.width)
    .map(([x, y]) => [x - span.minX / TILE, y - top]) }));
}

export function patchDecorCells(selection, snapshot) {
  const size = snapshot.decor.cellSize, needed = new Set();
  for (const { minX, leaves } of selection) for (const [tx, ty] of leaves) {
    const x = minX + tx * TILE, y = snapshot.worldTop + ty * TILE;
    for (let cy = Math.floor(y / size); cy <= Math.floor((y + TILE - 1) / size); cy++)
      for (let cx = Math.floor(x / size); cx <= Math.floor((x + TILE - 1) / size); cx++) needed.add(pair(cx, cy));
  }
  return snapshot.decor.cells.filter(({ cx, cy }) => needed.has(pair(cx, cy)));
}

/** Repairs are visual only. A changed biome layout, POI set, report or DZI
 * format requires a full bake. Sage belongs to the archived run. */
export async function checkPatchBaseline(root, data, worlds) {
  const base = [];
  for (const { world, minX, width } of worlds) {
    const json = async file => JSON.parse(await readFile(resolve(root, world, file), "utf8"));
    const m = await json("manifest.json"), d = (await json("map.dzi")).Image, r = m.regions?.[0];
    if (!m.complete || !m.baked || m.world !== world || !m.renderId || !m.generatedAt || m.liquidMask ||
        m.seed !== data.seed || m.terrainVersion !== data.version || (m.renderBackend ?? "cpu") !== "cpu" ||
        (m.powderVersion ?? 0) !== (data.powders ? 1 : 0) ||
        m.basinVersion !== data.basins?.version ||
        m.regions?.length !== 1 || r.minX !== minX || r.minY !== data.worldTop || r.fullW !== width || r.fullH !== data.height ||
        d?.Format !== "webp" || Number(d.TileSize) !== TILE || Number(d.Overlap) !== OVERLAP ||
        Number(d.Size?.Width) !== width || Number(d.Size?.Height) !== data.height) throw Error("Incompatible " + world + " baseline; use a full bake");
    const { sage, renderId, generatedAt, ...saved } = await readBakedWorldMetadata(root, world, data.seed);
    const fresh = JSON.parse(JSON.stringify(createBakedWorldMetadata(data.metadata, world, data.seed)));
    const changed = [...new Set([...Object.keys(saved), ...Object.keys(fresh)])].filter(k => !isDeepStrictEqual(saved[k], fresh[k]));
    if (changed.length) throw Error(world + " generation metadata changed (" + changed.join(", ") + "); use a full bake");
    base.push({ world, renderId: m.renderId, generatedAt: m.generatedAt });
  }
  if (new Set(base.map(m => m.renderId)).size !== 1) throw Error("Mixed baseline revisions");
  return base;
}

function neighborhood(points, size, low, high, scale = 1) {
  const cells = new Set();
  for (const [x, y] of points) {
    for (let cy = Math.max(0, y * scale + low); cy <= y * scale + high && cy * TILE < size.height; cy++)
      for (let cx = Math.max(0, x * scale + low); cx <= x * scale + high && cx * TILE < size.width; cx++) cells.add(pair(cx, cy));
  }
  return [...cells].map(coords);
}

async function visiblePixelsEqual(candidate, baseline) {
  if (candidate.equals(baseline)) return true;
  const [a, b] = await Promise.all([candidate, baseline].map(bytes => sharp(bytes).ensureAlpha().raw().toBuffer()));
  return a.equals(b);
}

/** leaves already have freshly rendered PNG cores. Restore untouched siblings
 * from archived lossless WebPs. Work is proportional to the selected footprint. */
export async function patchWorldPyramid({ world, width, height, max, leaves, cores, baseline, delta }) {
  const available = new Set(), files = [];
  const core = (l, x, y) => corePath(cores, world, l, x, y);
  async function hydrate(level, size, points) {
    for (const [x, y] of points) {
      const path = core(level, x, y);
      if (available.has(path)) continue;
      const shape = coreShape(size.width, size.height, x, y);
      const left = x ? OVERLAP : 0, top = y ? OVERLAP : 0;
      const image = sharp(resolve(baseline, mapFile(world, level, x, y)));
      const meta = await image.metadata();
      if (meta.format !== "webp" || meta.width !== Math.min(size.width - x * TILE, TILE + OVERLAP) + left ||
          meta.height !== Math.min(size.height - y * TILE, TILE + OVERLAP) + top) throw Error("Invalid baseline tile: " + mapFile(world, level, x, y));
      const pixels = await image.extract({ left, top, ...shape }).ensureAlpha().raw().toBuffer();
      await saveCore(path, pixels, shape.width, shape.height);
      available.add(path);
    }
  }
  let dirty = leaves, checked = 0;
  for (let level = max; level >= 0 && dirty.length; level--) {
    const size = levelSize(width, height, max, level);
    if (level < max) {
      const child = levelSize(width, height, max, level + 1);
      await hydrate(level + 1, child, neighborhood(dirty, child, 0, 1, 2));
      for (const [tx, ty] of dirty) await makeParent({ cores, world, level, tx, ty, ...coreShape(size.width, size.height, tx, ty),
        childWidth: child.width, childHeight: child.height, path: core(level, tx, ty) });
    }
    for (const [x, y] of dirty) available.add(core(level, x, y));
    const candidates = neighborhood(dirty, size, -1, 1);
    await hydrate(level, size, neighborhood(candidates, size, -1, 1));
    for (const [tx, ty] of candidates) {
      const relative = mapFile(world, level, tx, ty), path = resolve(delta, relative);
      await writeOverlap({ cores, world, level, tx, ty, levelWidth: size.width, levelHeight: size.height, path });
      const [before, after] = await Promise.all([resolve(baseline, relative), path].map(file => readFile(file)));
      if (await visiblePixelsEqual(after, before)) await unlink(path);
      else files.push({ path: relative, before: hash(before), after: hash(after) });
    }
    checked += candidates.length;
    dirty = [...new Set(dirty.map(([x, y]) => pair(Math.floor(x / 2), Math.floor(y / 2))))].map(coords);
  }
  return { files, checked };
}
