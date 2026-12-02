// Build a mode's neutral capture sky alpha once. Uniform chunks occupy just a
// directory entry. Fine silhouettes are packed separately from their overview
// levels so a distant camera never has to decode a native-resolution chunk.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { deflateSync, gzipSync, gunzipSync } from "node:zlib";
import sharp from "sharp";
import { SkyGuide, capturedSkyMask } from "../src/sky/mask.ts";
import { alphaLevels, CHUNK, COARSE_STEP } from "../src/sky/matte.ts";
import { SkyChunkBoundaries } from "./sky-chunk-boundaries.mjs";
import { staticSkyOpenings } from "./sky-temple-guides.mjs";

import { skyCaptureMaps } from "../src/sky/modes.ts";
const [cache, mod, mode = "regular"] = process.argv.slice(2);
if (!Object.hasOwn(skyCaptureMaps, mode)) throw Error("Unknown sky mode: " + mode);
if (!cache || !mod)
  throw Error("Pass the capture tile cache and noita_empty_world directory");
sharp.concurrency(1);
const guide = new SkyGuide(
  Uint8Array.from(
    gunzipSync(
      await readFile(
        new URL("../src/sky/sky-mask-" + mode + ".bin", import.meta.url),
      ),
    ),
  ).buffer,
);
const definitions = JSON.parse(
  await readFile(
    new URL("../src/data/tilesources.json", import.meta.url),
    "utf8",
  ),
);
const captures = definitions[skyCaptureMaps[mode]].map(
  ({ url, dziContent }) => {
    const image = JSON.parse(dziContent).Image;
    return {
      url: url.replace(/\.dzi$/, "_files/"),
      x: +image.TopLeft.X,
      y: +image.TopLeft.Y,
      w: +image.Size.Width,
      h: +image.Size.Height,
      overlap: +image.Overlap,
      tileSize: +image.TileSize,
      max: Math.ceil(
        Math.log2(Math.max(+image.Size.Width, +image.Size.Height)),
      ),
    };
  },
);
const biomes = JSON.parse(
  await readFile(
    new URL(
      "../lib/noita-telescope-vm/data/biome_backgrounds.json",
      import.meta.url,
    ),
    "utf8",
  ),
).biomes;
const byColor = new Map(biomes.map((b) => [parseInt(b.color, 16), b]));
const layoutFile = { regular: "biome_map", nightmare: "biome_map_nightmare", "ng-plus": "biome_map_newgame_plus" }[mode];
const layout = await sharp(resolve(mod, "data/biome_impl", layoutFile + ".png"))
  .removeAlpha()
  .toColourspace("srgb")
  .raw()
  .toBuffer({ resolveWithObject: true });
const staticScenes = await staticSkyOpenings(layout, byColor);
async function readTile(root, level, x, y) {
  const url = new URL(level + "/" + x + "_" + y + ".webp", root);
  const path = resolve(cache, url.hostname, "." + url.pathname);
  try {
    return await readFile(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { headers: { Origin: "https://dynamic-map.noitamap.com", Referer: "https://dynamic-map.noitamap.com/" }, signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw Error(response.status + " " + url);
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.toString("ascii", 8, 12) !== "WEBP")
        throw Error("Invalid WebP " + url);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, bytes);
      return bytes;
    } catch (error) {
      if (attempt === 3) throw error;
    }
  }
}
const coarseTiles = new Map();
async function coarseChunk(c, tx, ty) {
  const cx = tx >> 4,
    cy = ty >> 4,
    key = c.url + cx + "/" + cy;
  let pending = coarseTiles.get(key);
  if (!pending) {
    pending = readTile(c.url, c.max - 4, cx, cy).then((bytes) =>
      sharp(bytes)
        .removeAlpha()
        .toColourspace("srgb")
        .raw()
        .toBuffer({ resolveWithObject: true }),
    );
    coarseTiles.set(key, pending);
  }
  const { data, info } = await pending;
  const px = (tx % 16) * 32 + (cx ? c.overlap : 0),
    py = (ty % 16) * 32 + (cy ? c.overlap : 0);
  return (x, y) =>
    data.readUIntBE(((py + y) * info.width + px + x) * 3, 3) === 0;
}
const cols = (guide.width * guide.step) / CHUNK,
  rows = (guide.height * guide.step) / CHUNK;
const records = new Array(cols * rows);
const boundaries = new SkyChunkBoundaries(CHUNK);
async function processChunk(index) {
  const x = guide.left + (index % cols) * CHUNK,
    y = guide.top + Math.floor(index / cols) * CHUNK;
  const c = captures.find(
    (c) => x >= c.x && x < c.x + c.w && y >= c.y && y < c.y + c.h,
  );
  if (!c || c.tileSize !== CHUNK) throw Error("Capture missing at " + [x, y]);
  const tx = (x - c.x) / CHUNK,
    ty = (y - c.y) / CHUNK;
  const lx =
    (((x / CHUNK + layout.info.width / 2) % layout.info.width) +
      layout.info.width) %
    layout.info.width;
  const ly = Math.max(0, Math.min(layout.info.height - 1, y / CHUNK + 14));
  const color = layout.data.readUIntBE((ly * layout.info.width + lx) * 3, 3);
  const biome = byColor.get(color);
  const scene = staticScenes.get(color);
  // A height-limited background is absent above its horizon even inside an
  // isolated pocket of Hills. Retained surface scenery can enclose open sky
  // between leaves. A static temple has its own authored backing mask.
  const horizon =
    biome?.limit_background_image && !scene
      ? biome.background_image_height
      : -Infinity;
  const open = y < horizon;
  if (!open && !scene && !guide.intersects(x, y, CHUNK, CHUNK)) return 0;
  const black = await coarseChunk(c, tx, ty);
  const cell = new Uint8Array(32 * 32);
  let admitted = 0,
    fringe = false;
  for (let j = 0; j < 32; j++)
    for (let i = 0; i < 32; i++) {
      const wy = y + j * 16,
        v = guide.classify(x + i * 16, wy, 16);
      cell[j * 32 + i] = v;
      if (black(i, j) && (wy + 16 <= horizon || v >= 2)) admitted++;
      else if (v || wy < horizon) fringe = true;
    }
  if (!scene && admitted === 1024) return 1;
  if (!scene && !admitted && !fringe) return 0;
  const bytes = await readTile(c.url, c.max, tx, ty);
  const image = await sharp(bytes)
    .extract({left: tx ? c.overlap : 0, top: ty ? c.overlap : 0, width: CHUNK, height: CHUNK})
    .ensureAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = new Uint8ClampedArray(
      image.data.buffer,
      image.data.byteOffset,
      image.data.byteLength,
    );
  const rules = {
    classify(wx, wy) {
      if (wy < horizon) return 3;
      const value = cell[((wy - y) >> 4) * 32 + ((wx - x) >> 4)];
      if (!scene) return value;
      if (value === 3 || scene(lx * CHUNK + wx - x, ly * CHUNK + wy - y)) return 3;
      return Math.max(1, value);
    },
  };
  const chunk = { edges: null, pending: [] };
  const { bits } = capturedSkyMask(rules, x, y, 1, CHUNK, CHUNK, pixels,
    (spans, witnessed) => boundaries.record(chunk, spans, witnessed));
  return { ...chunk, bits };
}
function encodeChunk(chunk) {
  if (typeof chunk === "number") return chunk;
  const native = chunk.bits;
  if (native.every((b) => b === 0)) return 0;
  if (native.every((b) => b === 255)) return 1;
  return {
    fine: deflateSync(native, { level: 9 }),
    coarse: Buffer.concat(alphaLevels(native).slice(Math.log2(COARSE_STEP))),
  };
}
let next = 0;
async function run() {
  while (next < records.length) {
    const i = next++;
    records[i] = await processChunk(i);
    if ((i + 1) % 2100 === 0)
      console.log("Processed", i + 1, "of", records.length);
  }
}
await Promise.all(Array.from({ length: 4 }, run));
boundaries.resolve(records, cols);
for (let i = 0; i < records.length; i++) records[i] = encodeChunk(records[i]);
const mixed = records.filter((r) => typeof r === "object");
const header = Buffer.alloc(24 + records.length * 2 + (mixed.length + 1) * 4);
header.write("SKM2");
[guide.left, guide.top, cols, rows, mixed.length].forEach((n, i) =>
  header.writeInt32LE(n, 4 + i * 4),
);
let m = 0,
  offset = 0;
for (let i = 0; i < records.length; i++)
  header.writeUInt16LE(
    typeof records[i] === "number" ? records[i] : 2 + m++,
    24 + i * 2,
  );
for (let i = 0; i <= mixed.length; i++) {
  header.writeUInt32LE(offset, 24 + records.length * 2 + i * 4);
  if (i < mixed.length) offset += mixed[i].fine.length;
}
const overview = gzipSync(
  Buffer.concat([header, ...mixed.map((c) => c.coarse)]),
  { level: 9 },
);
const native = gzipSync(Buffer.concat(mixed.map((c) => c.fine)), { level: 9 });
await writeFile(
  new URL("../src/sky/" + mode + "-matte.bin", import.meta.url),
  overview,
);
await writeFile(
  new URL("../src/sky/" + mode + "-matte-fine.bin", import.meta.url),
  native,
);
console.log(
  mode + " sky matte",
  mixed.length,
  "mixed chunks,",
  overview.length,
  "overview bytes,",
  native.length,
  "detail bytes",
);
