// Build the regular capture's sky alpha once. Uniform chunks occupy just a
// directory entry. Fine silhouettes are packed separately from their overview
// levels so a distant camera never has to decode a native-resolution chunk.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { deflateSync, gzipSync, gunzipSync } from "node:zlib";
import sharp from "sharp";
import { SkyGuide, capturedSkyMask } from "../src/sky/mask.ts";
import { alphaLevels, CHUNK, COARSE_STEP } from "../src/sky/matte.ts";

const [cache, mod] = process.argv.slice(2);
if (!cache || !mod)
  throw Error("Pass the capture tile cache and noita_empty_world directory");
sharp.concurrency(1);
const guide = new SkyGuide(
  Uint8Array.from(
    gunzipSync(
      await readFile(
        new URL("../src/sky/sky-mask-regular.bin", import.meta.url),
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
const captures = definitions["dynamic-main-branch"].map(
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
const layout = await sharp(resolve(mod, "data/biome_impl/biome_map.png"))
  .removeAlpha()
  .toColourspace("srgb")
  .raw()
  .toBuffer({ resolveWithObject: true });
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
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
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
  const biome = byColor.get(
    layout.data.readUIntBE((ly * layout.info.width + lx) * 3, 3),
  );
  // A height-limited background is absent above its horizon even inside an
  // isolated pocket of Hills. Retained surface scenery can enclose open sky
  // between leaves. A static temple has its own authored backing mask.
  const horizon =
    biome?.limit_background_image && !guide.templeAt(x, y)
      ? biome.background_image_height
      : -Infinity;
  const open = y < horizon;
  if (!open && !guide.intersects(x, y, CHUNK, CHUNK)) return 0;
  const black = await coarseChunk(c, tx, ty);
  let admitted = 0,
    fringe = false;
  for (let j = 0; j < 32; j++)
    for (let i = 0; i < 32; i++) {
      const wy = y + j * 16,
        v = guide.classify(x + i * 16, wy, 16);
      if (black(i, j) && (wy + 16 <= horizon || v >= 2)) admitted++;
      else if (v || wy < horizon) fringe = true;
    }
  if (admitted === 1024) return 1;
  if (!admitted && !fringe) return 0;
  const bytes = await readTile(c.url, c.max, tx, ty);
  const image = await sharp(bytes)
    .ensureAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const left = tx ? c.overlap : 0,
    top = ty ? c.overlap : 0;
  const w = image.info.width,
    h = image.info.height,
    pixels = new Uint8ClampedArray(
      image.data.buffer,
      image.data.byteOffset,
      image.data.byteLength,
    );
  // Keep the original DZI overlap while tracing connectivity. A temple's
  // coarse protected cells override the exterior at its windows and walls.
  const rules = open
    ? {
        classify(wx, wy, size) {
          return wx >= x &&
            wx < x + CHUNK &&
            wy >= y &&
            wy < Math.min(y + CHUNK, horizon)
            ? 3
            : guide.classify(wx, wy, size);
        },
      }
    : guide;
  const mask = capturedSkyMask(rules, x - left, y - top, 1, w, h, pixels).bits;
  const native = Buffer.alloc((CHUNK * CHUNK) / 8);
  for (let j = 0; j < CHUNK; j++)
    for (let i = 0; i < CHUNK; i++) {
      const n = (top + j) * w + left + i;
      if (mask[n >>> 3] & (1 << (n & 7)))
        native[j * 64 + (i >>> 3)] |= 1 << (i & 7);
    }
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
  new URL("../src/sky/regular-matte.bin", import.meta.url),
  overview,
);
await writeFile(
  new URL("../src/sky/regular-matte-fine.bin", import.meta.url),
  native,
);
console.log(
  " regular sky matte",
  mixed.length,
  "mixed chunks,",
  overview.length,
  "overview bytes,",
  native.length,
  "detail bytes",
);
