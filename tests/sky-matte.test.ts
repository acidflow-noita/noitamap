import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gunzipSync, inflateSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { alphaLevels, skyDirectory, SkyMatte } from "../src/sky/matte";
import { painterFromArchive } from "../src/sky/art";
import { startingSky } from "../src/sky/start-state";
import { createPlaneOwnership } from "../src/telescope/terrain-policy";
import { createWorldMaterialSampler } from "../src/telescope/world-material-sampler";
import { MATERIAL_NAMES_BY_ID } from "../lib/noita-telescope-vm/js/engine_resolve/engine_data.js";
import { expectedMaterials, loadFixture } from "../lib/noita-telescope-vm/test/helpers/fixtures.mjs";

function load(name: string) {
  return Uint8Array.from(
    gunzipSync(readFileSync(new URL("../src/sky/" + name, import.meta.url))),
  ).buffer;
}
function fixture() {
  const fine = vi.fn(async () => load("regular-matte-fine.bin"));
  return { fine, matte: new SkyMatte(load("regular-matte.bin"), fine) };
}

it("shares a failed silhouette download across tiles and recovers when it is available", async () => {
  const { matte, fine } = fixture();
  fine.mockRejectedValueOnce(new Error("offline"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const rect = { x: -6144, y: -5632, width: 1536, height: 1024, step: 2 };
  try {
    await expect(matte.raster(rect)).rejects.toThrow("offline");
    await expect(matte.raster(rect)).rejects.toThrow("offline");
    expect(fine).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1101);
    expect(await matte.raster(rect)).toBeInstanceOf(Uint8Array);
    expect(fine).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});

it("uses the small overview mask until the first detailed silhouette is visible", async () => {
  const { matte, fine } = fixture();
  const rect = { x: -6144, y: -5632, width: 96, height: 64, step: 16 };
  const overview = await matte.raster(rect);
  expect(overview?.some((a) => a > 0 && a < 255)).toBe(true);
  expect(fine).not.toHaveBeenCalled();
  const detail = await matte.raster({
    ...rect,
    width: 1536,
    height: 1024,
    step: 1,
  });
  expect(fine).toHaveBeenCalledOnce();
  for (let y = 0; y < rect.height; y++)
    for (let x = 0; x < rect.width; x++) {
      let coverage = 0;
      for (let j = 0; j < 16; j++)
        for (let i = 0; i < 16; i++)
          coverage += detail![(16 * y + j) * 1536 + 16 * x + i];
      if (overview![y * rect.width + x] !== Math.round(coverage / 256))
        throw Error("Mismatched temple coverage at " + [x, y]);
    }
});

it("opens the high Hills strip, temple windows and air around Minä while preserving rock and room backing", async () => {
  const { matte } = fixture();
  async function coverage(x: number, y: number) {
    return (
      (await matte.raster({ x, y, width: 1, height: 1, step: 1 }))?.[0] ?? 0
    );
  }
  for (const dx of [-35840, 0, 35840]) {
    expect(await coverage(dx + 13056, -5376)).toBe(255);
    expect(await coverage(dx + 13056, -8192)).toBe(255);
    expect(await coverage(dx - 5152, -5312)).toBe(255);
    expect(await coverage(dx - 5664, -5056)).toBe(0);
  }
  expect(await coverage(216, -92)).toBe(255);
  expect(await coverage(1050, 150)).toBe(0);
});

it("matches the Watchtower's isolated slab with grid and rigid-body updates paused", async () => {
  // Noita dev, Regular NG0, 2026-12-12. Frame 23 one-cell material checks
  // with DEBUG_PAUSE_GRID_UPDATE and DEBUG_PAUSE_BOX2D enabled. The crossing
  // was positive for templeslab_static and negative for air.
  const seed = 786433191;
  const { generate } = await import("../lib/noita-telescope-vm/test/helpers/generate.mjs");
  const { W, layers, biomeData } = await generate({ seed });
  const sample = createWorldMaterialSampler({ seed, worldSize: W, tileLayers: layers, biomeData });
  const material = (x: number, y: number) => MATERIAL_NAMES_BY_ID[sample(x, y)];
  const slab = "templeslab_static", air = "air";
  const profile = [slab, slab, slab, air, air, air, air, air, air, air, slab, air, air, air];
  expect(profile.map((_, i) => material(14215 + i, -663))).toEqual(profile);
  expect(profile.map((_, i) => material(14225, -673 + i))).toEqual(profile);
  expect(material(14214, -660)).toBe(slab);
  for (const [x, y] of [[14216, -661], [14215, -660], [14217, -658], [14218, -657], [14220, -661], [14244, -688]])
    expect(material(x, y), String([x, y])).toBe(air);
});

it("shows the seeded sky through the Watchtower opening and preserves the captured slab edge", async () => {
  const capture = loadFixture("watchtower_slabs");
  const { x, y, w: width, h: height } = capture.world;
  const rect = { x, y, width, height, step: 1 };
  const alpha = await fixture().matte.raster(rect);
  if (!alpha) throw new Error("Missing Watchtower sky mask");
  const at = (wx: number, wy: number) => (wy - y) * width + wx - x;
  const opening = at(14225, -663), edge = at(14217, -663);
  const materials = expectedMaterials(capture)!;
  // Same frame with normal updates: the opening now tests positive for air
  // and negative for templeslab_static. The two controls remain unchanged.
  expect([capture.seed, capture.ngPlus]).toEqual([786433191, 0]);
  expect([materials[opening], materials[at(14215, -663)], materials[at(14218, -663)]])
    .toEqual(["air", "templeslab_static", "air"]);
  expect([alpha[opening], alpha[edge]]).toEqual([255, 0]);

  // Independent 64×64 DZI crops, level 17/62_60.webp, Regular and dynamic.
  // Opaque black maps to 255 and every other pixel to 0. Fourteen of the
  // material dump's air cells have visible dark artwork in both captures.
  expect(createHash("sha256").update(alpha).digest("hex")).toBe(
    "1da064d2188d32176b8cf2513fdbafcfb83d87bdb0285ec398658aaf868ee554",
  );

  const { generate } = await import("../lib/noita-telescope-vm/test/helpers/generate.mjs");
  const { W, layers, biomeData, GENERATOR_CONFIG } = await generate({ seed: capture.seed });
  const ownership = createPlaneOwnership(layers, biomeData.pixels, biomeData.pixels, GENERATOR_CONFIG, W);
  expect(ownership.at(14225, -663)).toBe(-1);
  const art = readFileSync(new URL("../src/sky/sky-art.bin", import.meta.url));
  const state = startingSky(capture.seed, 0, new Date("2026-12-12T00:05:00Z"));
  const paint = await painterFromArchive(Uint8Array.from(art).buffer, state);
  const rgba = paint(rect, alpha);
  // Browser observation at native scale and the same seed and UTC hour.
  expect([...rgba.subarray(4 * opening, 4 * opening + 4)]).toEqual([164, 164, 163, 255]);
  expect(rgba[4 * edge + 3]).toBe(0);
});

it("keeps native sky continuous through window frames, grass and captured props", async () => {
  const { matte } = fixture();
  for (const [x, y] of [
    [-2095, -4523], [-2049, -4523], [-2048, -4523], [-2016, -4523], // Potion temple window crosses a DZI edge.
    [-5165, -5230], [-5154, -5230], [2752, -4991], [2799, -4991], [6946, -4879],
    [2719, -4985], [-5706, -5366], [-28928, -4866], [38569, -4985], [14328, -5], // Enclosed gaps at native scale.
  ]) {
    expect((await matte.raster({ x, y, width: 1, height: 1, step: 1 }))?.[0], String([x, y])).toBe(255);
  }
  for (const [x, y] of [[-1952, -4768], [2688, -4640], [6965, -4878]]) {
    expect((await matte.raster({ x, y, width: 1, height: 1, step: 1 }))?.[0] ?? 0, String([x, y])).toBe(0);
  }
});

it.each(['ng-plus', 'nightmare'])('matches the %s overview across all three captured worlds', async mode => {
  const { skyOverviewRect: rect } = await import('../src/sky/overview');
  const packed = new Uint8Array(load(mode + '-sky-overview.bin'));
  const fine = vi.fn(async () => load(mode + '-matte-fine.bin'));
  const matte = new SkyMatte(load(mode + '-matte.bin'), fine);
  const alpha = await matte.raster(rect);
  expect(alpha).toBeTruthy();
  expect(packed.length).toBe(rect.width * rect.height * 4);
  expect(Buffer.from(packed.filter((_, i) => i % 4 === 3)).equals(Buffer.from(alpha!))).toBe(true);
  expect(fine).not.toHaveBeenCalled();
  expect(await matte.raster({ x: 0, y: 30000, width: 1, height: 1, step: 1 })).toBeNull();
});

it('matches every native coverage sample when switching zoom levels in a mixed sky chunk', async () => {
  const source = load('regular-matte.bin');
  const { cols, dir, offsets } = skyDirectory(source);
  const index = dir.findIndex(id => id > 1);
  const record = dir[index] - 2;
  const first = offsets.getUint32(record * 4, true);
  const last = offsets.getUint32((record + 1) * 4, true);
  const archive = load('regular-matte-fine.bin');
  const reference = alphaLevels(inflateSync(new Uint8Array(archive, first, last - first)));
  const read = vi.fn(async () => archive);
  const matte = new SkyMatte(source, read);
  const x = matte.left + 512 * (index % cols);
  const y = matte.top + 512 * Math.floor(index / cols);
  for (const step of [4, 1, 8, 2, 4]) {
    const width = 512 / step;
    const actual = await matte.raster({ x, y, width, height: width, step });
    const expected = reference[Math.log2(step)];
    expect(Buffer.from(actual ?? new Uint8Array(expected.length)).equals(expected)).toBe(true);
  }
  expect(read).toHaveBeenCalledOnce();
});
