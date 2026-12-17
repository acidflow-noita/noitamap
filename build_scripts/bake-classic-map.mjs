#!/usr/bin/env node
/** Flatten the current Regular capture, sky, baked terrain and Moon artwork
 * into three complete classic DZIs. Each level is reduced from the one above.
 * Run with node --import tsx. No network requests or deployment. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import { TILE, OVERLAP, levelSize, reduce2 } from './terrain-pyramid.mjs';
import { painterFromArchive } from '../src/sky/art.ts';
import { startingSky } from '../src/sky/start-state.ts';
import { SkyMatte } from '../src/sky/matte.ts';
import { bakedTileLayout, tileDigest } from '../src/telescope/baked-tile-index.ts';
import { questMoonEffect } from '../src/telescope/quest-moon.ts';
import { bakedSkyOverviewName, skyOverviewVersion } from '../src/sky/overview.ts';
const source = fileURLToPath(new URL('../src/', import.meta.url));

const sides = ['left', 'middle', 'right'];
const MAX = 17, WIDTH = 70 * TILE, HEIGHT = 144 * TILE, TOP = -31744;
const SEED = 786433191, FORMAT = 'classic-v1';
const terrain = bakedTileLayout(WIDTH, HEIGHT, TILE);
const sha = data => createHash('sha256').update(data).digest('hex');
const readJSON = async path => JSON.parse(await readFile(path, 'utf8'));
const unpack = bytes => Uint8Array.from(gunzipSync(bytes)).buffer;
const name = (x, y) => x + '_' + y + '.webp';
const elapsed = () => Math.round(process.uptime()) + 's';

async function checkSources(bake, captures, out) {
  const defs = await readJSON(join(source, 'data/tilesources.json'));
  const worlds = await Promise.all(sides.map(async (side, i) => {
    const pw = i - 1, left = (pw - 0.5) * WIDTH, width = WIDTH + (i === 2 ? 0 : TILE);
    const project = 'regular-main-branch-' + side;
    const base = defs['dynamic-main-branch'].find(t => new URL(t.url).hostname.startsWith('dynamic-main-branch-' + side + '.'));
    const capture = join(captures, side, 'v1'), dir = join(bake, side);
    const [meta, manifest, descriptor, proof, version, dzi] = await Promise.all([
      readJSON(join(dir, 'generation.json')), readJSON(join(dir, 'manifest.json')),
      readJSON(join(dir, 'map.dzi')), readJSON(join(capture, 'regular-background.json')),
      readFile(join(capture, 'currentVersion.txt'), 'utf8'), readFile(join(capture, new URL(base.url).pathname), 'utf8')
    ]);
    assert.equal(proof.url, base.url);
    assert.equal(proof.format, 'regular-bg-v1');
    assert.equal(version.trim(), proof.version);
    assert.equal(base.versionHint, proof.version);
    assert.equal(dzi, base.dziContent);
    assert.equal(sha(dzi), proof.descriptorSha256);
    for (const [image, w] of [[JSON.parse(dzi).Image, width], [descriptor.Image, WIDTH]]) {
      assert.deepEqual([image.Format, +image.TileSize, +image.Overlap, +image.Size.Width, +image.Size.Height,
        +image.TopLeft.X, +image.TopLeft.Y], ['webp', TILE, OVERLAP, w, HEIGHT, left, TOP]);
    }
    assert.equal(meta.dailySeed, false, 'The classic map requires a non-Daily generation');
    assert.deepEqual(meta.parallelWorlds, [pw]);
    assert.equal(meta.worldSize, 70);
    assert.equal(manifest.complete, true);
    assert.equal(manifest.world, side);
    assert.equal(manifest.tileCount, terrain.count);
    assert.equal(manifest.moonLayerVersion, 1);
    assert.ok(Number.isSafeInteger(manifest.skyStartedAt));
    for (const item of [meta, manifest]) {
      assert.deepEqual([item.seed, item.gameMode, item.ngPlus, item.renderId, item.skyStartedAt],
        [SEED, 'normal', 0, manifest.renderId, manifest.skyStartedAt]);
    }
    assert.equal(manifest.generatedAt, meta.generatedAt);
    assert.equal(manifest.tileIndex.generatedAt, manifest.generatedAt);
    const digest = manifest.tileIndex.sha256;
    assert.match(digest, /^[a-f0-9]{64}$/);
    const hashes = await readFile(join(dir, 'tile-hashes-' + digest + '.bin'));
    assert.equal(hashes.length, terrain.count * 32);
    assert.equal(sha(hashes), digest);
    if (side === 'middle') {
      assert.equal(manifest.skyOverviewVersion, skyOverviewVersion);
      const img = await sharp(join(dir, bakedSkyOverviewName(SEED, manifest.skyStartedAt))).metadata();
      assert.deepEqual([img.format, img.width, img.height], ['webp', 1680, 504]);
      const sites = new Set(meta.pixelScenesByPW['0,0'].map(s => questMoonEffect(s.key)).filter(Boolean));
      assert.deepEqual(sites, new Set(['sun', 'dark_sun']));
    }
    const leaf = project + '-classic-' + SEED;
    const path = 'maps/' + project + '/' + leaf;
    return { side, left, width, dzi, hashes, path, version: proof.version, captureHash: proof.tilesSha256,
      art: join(capture, new URL(base.url).pathname.replace(/\.dzi$/, '_files')),
      overlay: join(dir, 'map_files', String(MAX)), output: join(out, side, path + '_files'),
      clock: manifest.skyStartedAt, renderId: manifest.renderId };
  }));
  assert.equal(new Set(worlds.map(w => w.renderId)).size, 1);
  assert.equal(new Set(worlds.map(w => w.clock)).size, 1);
  return worlds;
}

async function raw(bytes, width, height, format = 'webp') {
  const { data, info } = await sharp(bytes, { ignoreIcc: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.deepEqual([info.width, info.height, info.channels], [width, height, 4], format + ' dimensions');
  return data;
}
async function layer(path, tx, ty, columns, digest) {
  const bytes = await readFile(path);
  const hash = sha(bytes);
  if (digest) assert.equal(hash, digest, 'Wrong baked tile ' + path);
  const x0 = tx === 0 ? 0 : OVERLAP, y0 = ty === 0 ? 0 : OVERLAP;
  const width = TILE + x0 + (tx + 1 === columns ? 0 : OVERLAP);
  const height = TILE + y0 + (ty + 1 === HEIGHT / TILE ? 0 : OVERLAP);
  const data = await raw(bytes, width, height);
  return { data, width, start: (y0 * width + x0) * 4, hash };
}

// The capture is opaque. At native resolution the matte is binary. As in
// overview-layer.ts, add the masked light before drawing transparent terrain.
function over(dst, d, src, s) {
  const a = src[s + 3];
  if (!a) return;
  if (a === 255) {
    dst[d] = src[s]; dst[d + 1] = src[s + 1]; dst[d + 2] = src[s + 2];
  } else {
    for (let c = 0; c < 3; c++) dst[d + c] = Math.round((src[s + c] * a + dst[d + c] * (255 - a)) / 255);
  }
}
async function preparePainter(start) {
  const [art, coarse, fine, moon, dark] = await Promise.all([
    ...['sky-art.bin','regular-matte.bin','regular-matte-fine.bin'].map(f => readFile(join(source, 'sky', f))),
    ...['moon.png','dark-moon.png'].map(f => raw(join(source, 'portals/suns', f), TILE, TILE, 'png'))
  ]);
  return {
    paint: await painterFromArchive(Uint8Array.from(art).buffer, startingSky(SEED, 0, new Date(start)), [], 'regular'),
    matte: new SkyMatte(unpack(coarse), async () => unpack(fine)),
    // src/portals/suns/moon-foreground.ts, including the non-aligned dark Moon.
    moons: [{ y: -26112, pixels: moon }, { y: 37512, pixels: dark }]
  };
}
async function compose(worlds, painter, index, tx, ty, row) {
  const world = worlds[index], x = world.left + tx * TILE, y = TOP + ty * TILE;
  // The extra column overlaps the first terrain tile in the next world.
  const owner = tx === WIDTH / TILE ? worlds[index + 1] : world;
  const column = tx % (WIDTH / TILE);
  const rect = { x, y, width: TILE, height: TILE, step: 1 };
  const [bg, fg, coverage] = await Promise.all([
    layer(join(world.art, String(MAX), name(tx, ty)), tx, ty, world.width / TILE),
    layer(join(owner.overlay, name(column, ty)), column, ty, WIDTH / TILE,
      tileDigest(owner.hashes, terrain.levels, MAX, column, ty)),
    painter.matte.raster(rect)
  ]);
  const sky = coverage && painter.paint(rect, coverage);
  const dst = Buffer.from(row);
  let skyPixels = 0, terrainPixels = 0, visibleSky = 0, moonPixels = 0;
  for (let j = 0; j < TILE; j++) {
    let d = (j * world.width + tx * TILE) * 4;
    let b = bg.start + j * bg.width * 4, f = fg.start + j * fg.width * 4;
    bg.data.copy(dst, d, b, b + TILE * 4);
    for (let i = j * TILE; i < (j + 1) * TILE; i++, d += 4, f += 4) {
      if (dst[d + 3] !== 255) throw Error('Unexpected transparent capture at ' + x + ',' + y);
      if (sky && coverage[i]) {
        skyPixels++;
        if (fg.data[f + 3] < 255) visibleSky++;
        for (let c = 0; c < 3; c++) dst[d + c] = Math.min(255, dst[d + c] + sky[i * 4 + c]);
      }
      if (fg.data[f + 3]) {
        terrainPixels++;
        over(dst, d, fg.data, f);
      }
    }
  }
  if (x === 0) for (const moon of painter.moons) {
    for (let wy = Math.max(y, moon.y); wy < Math.min(y, moon.y) + TILE; wy++) {
      let d = ((wy - y) * world.width + tx * TILE) * 4;
      for (let i = (wy - moon.y) * TILE * 4; i < (wy + 1 - moon.y) * TILE * 4; i += 4, d += 4) {
        if (moon.pixels[i + 3]) moonPixels++;
        over(dst, d, moon.pixels, i);
      }
    }
  }
  return { hash: bg.hash, skyPixels, terrainPixels, visibleSky, moonPixels };
}

function copyRows(src, from, srcStride, dst, to, dstStride, width, height) {
  for (let j = 0; j < height; j++, from += srcStride, to += dstStride)
    src.copy(dst, to, from, from + width);
}
function reduce(job) {
  const { prev, current, row, x, width, childWidth, h } = job;
  const x0 = x * TILE, w = Math.min(TILE, width - x0);
  const cw = Math.min(w * 2, childWidth - x0 * 2);
  const ch = (prev.byteLength + (current?.byteLength ?? 0)) / (4 * childWidth);
  const pixels = Buffer.allocUnsafe(ch * cw * 4);
  let offset = 0;
  for (const input of [prev, current]) if (input) {
    const rows = input.byteLength / (childWidth * 4);
    copyRows(Buffer.from(input), x0 * 8, childWidth * 4, pixels, offset, cw * 4, cw * 4, rows);
    offset += rows * cw * 4;
  }
  const filtered = reduce2(pixels, cw, ch);
  assert.deepEqual([filtered.width, filtered.height], [w, h]);
  copyRows(filtered.data, 0, w * 4, Buffer.from(row), x0 * 4, width * 4, w * 4, h);
}

async function encode(job, world) {
  const { prev, row, next, x, y, level, width } = job;
  const left = Math.max(0, x * TILE - OVERLAP), right = Math.min(width, (x + 1) * TILE + OVERLAP);
  const w = right - left, h = row.byteLength / (4 * width);
  const before = prev ? OVERLAP : 0, after = next ? Math.min(OVERLAP, next.byteLength / (4 * width)) : 0;
  const height = h + before + after, stride = width * 4;
  const pixels = Buffer.allocUnsafe(w * height * 4);
  if (prev) copyRows(Buffer.from(prev), prev.byteLength - before * stride + left * 4, stride, pixels, 0, w * 4, w * 4, before);
  copyRows(Buffer.from(row), left * 4, stride, pixels, before * w * 4, w * 4, w * 4, h);
  if (next) copyRows(Buffer.from(next), left * 4, stride, pixels, (before + h) * w * 4, w * 4, w * 4, after);
  const bytes = await sharp(pixels, { raw: { width: w, height, channels: 4 } })
    .webp({ lossless: true, effort: 0 }).toBuffer();
  const file = level + '/' + name(x, y);
  assert.ok((await raw(bytes, w, height)).equals(pixels), 'WebP roundtrip mismatch ' + world.side + '/' + file);
  await writeFile(join(world.output, file), bytes, { flag: 'wx' });
  return { file, hash: sha(bytes), bytes: bytes.length };
}

async function runWorker(worlds) {
  sharp.concurrency(1);
  const painter = await preparePainter(worlds[0].clock);
  parentPort.on('message', async job => {
    try {
      let result;
      if (job.kind === 'compose') result = await compose(worlds, painter, job.index, job.x, job.y, job.row);
      else if (job.kind === 'reduce') reduce(job);
      else if (job.kind === 'encode') result = await encode(job, worlds[job.index]);
      else throw Error('Unknown operation');
      parentPort.postMessage({ result });
    } catch (error) { parentPort.postMessage({ error: error.stack }); }
  });
}

function workerPool(count, worlds) {
  const workers = Array.from({ length: count }, () => {
    const worker = new Worker(new URL(import.meta.url), { workerData: worlds });
    let resolveJob, rejectJob, failure;
    worker.on('error', error => { failure = error; rejectJob?.(error); });
    worker.on('message', ({ result, error }) => error ? rejectJob(Error(error)) : resolveJob(result));
    return {
      run: job => new Promise((resolve, reject) => {
        if (failure) return reject(failure);
        resolveJob = resolve; rejectJob = reject; worker.postMessage(job);
      }),
      close: () => worker.terminate()
    };
  });
  return {
    async run(n, job) {
      let next = 0;
      const results = [];
      await Promise.all(workers.map(async worker => {
        while (next < n) {
          const x = next++;
          results[x] = await worker.run({ ...job, x });
        }
      }));
      return results;
    },
    close: () => Promise.all(workers.map(worker => worker.close()))
  };
}

// Three rows of each level are sufficient for two-pixel gutters above and
// below each tile. Pair consecutive rows to feed the next lower level.
async function assemble(world, index, pool) {
  const states = Array.from({ length: MAX + 1 }, (_, level) => {
    const { width, height } = levelSize(world.width, HEIGHT, MAX, level);
    return { width, height, columns: Math.ceil(width/TILE), rows: Math.ceil(height/TILE),
      raw: [], tiles: Array(Math.ceil(height/TILE)), west: [], east: [] };
  });
  await Promise.all(states.map((_, level) => mkdir(join(world.output, String(level)), { recursive: true })));
  const coverage = { skyPixels: 0, visibleSky: 0, terrainPixels: 0, moonPixels: 0 };
  const sourceHash = createHash('sha256');
  async function produce(level, y, prev, current) {
    const s = states[level];
    const { width, height, columns, rows } = s;
    const h = Math.min(TILE, height - y * TILE);
    const row = s.raw[y % 3]?.byteLength === h * width * 4
      ? s.raw[y % 3] : new SharedArrayBuffer(h * width * 4);
    s.raw[y % 3] = row;
    if (level === MAX) {
      const stats = await pool.run(columns, { kind: 'compose', row, y, index });
      for (const [x, item] of stats.entries()) {
        sourceHash.update(MAX + '/' + name(x, y) + ' ' + item.hash + '\n');
        for (const key of Object.keys(coverage)) coverage[key] += item[key];
      }
      if (!(y % 16)) console.log(elapsed(), world.side, 'native row', y + 1, 'of', rows);
    } else {
      await pool.run(columns, { kind: 'reduce', prev, current, childWidth: states[level + 1].width, row, width, h });
    }
    if (level >= 8) {
      const shared = TILE / 2 ** (MAX - level);
      for (const [at, target] of [[0, s.west], [70 * shared, s.east]]) if (at < width) {
        const bytes = Buffer.allocUnsafe(shared * h * 4);
        copyRows(Buffer.from(row), at * 4, width * 4, bytes, 0, shared * 4, shared * 4, h);
        target.push(sha(bytes));
      }
    }
    const band = j => j < 0 || j >= rows ? null : s.raw[j % 3];
    async function publish(j) {
      s.tiles[j] = await pool.run(columns, { kind: 'encode', index, level, width, y: j,
        prev: band(j - 1), row: band(j), next: band(j + 1) });
    }
    if (y) await publish(y - 1);
    if (y === rows - 1) await publish(y);
    if (level && ((y & 1) || y === rows - 1)) {
      const first = y & ~1;
      await produce(level - 1, first / 2, band(first), band(first + 1));
    }
  }
  for (let y = 0; y < states[MAX].rows; y++) await produce(MAX, y);
  for (let level = MAX - 1; level >= 0; level--) {
    const { rows, columns } = states[level];
    for (let y = 0; y < rows; y++) {
      const paths = Array.from({ length: columns }, (_, x) => level + '/' + name(x, y));
      const hashes = await Promise.all(paths.map(async path => sha(await readFile(join(world.art, path)))));
      for (const [i, path] of paths.entries()) sourceHash.update(path + ' ' + hashes[i] + '\n');
    }
  }
  assert.equal(sourceHash.digest('hex'), world.captureHash, 'Original capture digest');
  const levels = states.map(({ width, height, tiles, west, east }) => ({
    width, height, tiles: tiles.flat(), west, east
  }));
  assert.ok(coverage.visibleSky && coverage.terrainPixels);
  assert.equal(coverage.moonPixels > 0, index === 1);
  const files = levels.flatMap(l => l.tiles);
  assert.equal(files.length, index === 2 ? 13488 : 13704);
  const hash = createHash('sha256');
  for (let i = MAX; i >= 0; i--)
    for (const tile of levels[i].tiles) hash.update(tile.file + ' ' + tile.hash + '\n');
  return { levels, proof: { seed: SEED, format: FORMAT, side: world.side, renderId: world.renderId,
    skyStartedAt: world.clock, captureVersion: world.version, sourceSha256: world.captureHash,
    descriptorSha256: sha(world.dzi), tileCount: files.length, tilesSha256: hash.digest('hex'),
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0), coverage } };
}

async function main() {
  const [bake, captures, out, workers = '12'] = process.argv.slice(2);
  if (!out || !Number.isInteger(+workers) || +workers < 1 || +workers > 64)
    throw Error('Usage: UV_THREADPOOL_SIZE=16 node --import tsx build_scripts/bake-classic-map.mjs <bake> <captures> <new-output> [worker-count]');
  await mkdir(dirname(resolve(out)), { recursive: true });
  const tmp = resolve(out) + '.building-' + Date.now();
  const worlds = await checkSources(bake, captures, tmp);
  await mkdir(tmp);
  const pool = workerPool(+workers, worlds), results = [];
  try {
    for (const [i, world] of worlds.entries()) {
      const result = await assemble(world, i, pool);
      if (i > 0) for (let level = 8; level <= MAX; level++) {
        assert.deepEqual(results[i - 1].levels[level].east, result.levels[level].west,
          'Mismatched world join at level ' + level);
      }
      results.push(result);
      console.log(elapsed(), JSON.stringify(result.proof));
    }
  } finally { await pool.close(); }
  const version = FORMAT + '-' + sha(JSON.stringify(results.map(r => r.proof))).slice(0, 20);
  for (const [i, { side, path, dzi }] of worlds.entries()) {
    const proof = { ...results[i].proof, version, descriptor: path + '.dzi' };
    await Promise.all([
      writeFile(join(tmp, side, 'currentVersion.txt'), version),
      writeFile(join(tmp, side, 'regular-classic.json'), JSON.stringify(proof, null, 2) + '\n'),
      writeFile(join(tmp, side, path + '.dzi'), dzi)
    ]);
  }
  await rename(tmp, resolve(out));
  console.log(elapsed(), 'Complete', version);
}
if (!isMainThread) await runWorker(workerData);
else if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
export { preparePainter, compose, workerPool, reduce, encode, checkSources };
