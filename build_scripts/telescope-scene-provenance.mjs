import { createHash } from "node:crypto";
import { readdir, readFile, access } from "node:fs/promises";
import { resolve, relative } from "node:path";

export async function sceneInputFingerprint(root, watchFile = (_file) => {}) {
  let approximateFork = process.env.NOITAMAP_TELESCOPE || "lib/noita-telescope";
  try {
    await access(resolve(root, approximateFork, "js"));
  } catch {
    approximateFork = "lib/noita-telescope";
  }
  const files = [
    "public/data.zip",
    "public/pixel_scenes.zip",
    "public/wang_tiles.zip",
    "build_scripts/telescope-scene-fixture.ts",
    "build_scripts/telescope-scene-worker.mjs",
    "build_scripts/prepare-scene-art.ts",
    "src/telescope/scene-art-pack.ts",
    "src/telescope/terrain-material-atlas.ts",
    "src/telescope/scene-colors.ts",
    "src/telescope/scene-png.ts",
    "src/telescope/scene-options.ts",
    "src/telescope/pixel-scene-spawns.ts",
    "src/telescope/scene-contact-materials.json",
    "src/telescope/quest-moon.ts",
    "src/telescope/scene-liquid-art.ts",
    "src/telescope/scene-liquid-palette.json",
    "src/telescope/terrain-metadata.ts",
    "build_scripts/vite-telescope-browser.ts",
    "build_scripts/vite-telescope-inputs.ts",
    "build_scripts/vite-data-archives.ts",
    "build_scripts/wasm-wang.ts",
    "build_scripts/packed-wang.ts",
    "build_scripts/vite-generation-inputs.ts",
    "build_scripts/vite-wand-inputs.ts",
    "src/telescope/template-inputs.ts",
    "src/telescope/wang-page.ts",
    "src/telescope/scene-pack.ts",
    "src/telescope/scene-pixel-runs.ts",
    "src/telescope/static-terrain-mask.ts",
    "src/telescope/temple-mask-placements.ts",
    "src/telescope/png-decode.ts",
    "src/telescope/mountain-stamp-materials.ts",
    "src/telescope/worker-scenes.ts",
    "src/telescope/telescope-asset-paths.ts",
    "src/telescope/telescope-assets.ts",
    "src/telescope/zip-extraction-shim.ts",
    "src/telescope/full-pixel-data.ts",
  ];
  async function walk(path) {
    for (const entry of await readdir(resolve(root, path), {
      withFileTypes: true,
    })) {
      const next = `${path}/${entry.name}`;
      if (entry.isDirectory()) await walk(next);
      else if (/\.(js|ts|json|bin|png|csv)$/.test(next)) files.push(next);
    }
  }
  // Scene packs depend on the project-owned generators and local aliases.
  await walk("src/worldgen");
  for (const fork of new Set([approximateFork, "lib/noita-telescope-vm"]))
    for (const directory of ["js", "data"]) await walk(`${fork}/${directory}`);
  const hash = createHash("sha256");
  hash.update(`approximate-fork:${approximateFork}\0`);
  for (const path of files.sort()) {
    watchFile(resolve(root, path));
    const data = await readFile(resolve(root, path));
    hash
      .update(relative(root, resolve(root, path)))
      .update("\0")
      .update(String(data.length))
      .update("\0")
      .update(data);
  }
  return hash.digest("hex");
}
