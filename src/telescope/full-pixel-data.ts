import edges from "../../lib/noita-telescope-vm/data/edge_atlas.bin?url";
import atlas from "../../lib/noita-telescope-vm/data/material_atlas.bin?url";
import layout from "../../lib/noita-telescope-vm/data/material_atlas.json?url";
import flags from "../../lib/noita-telescope-vm/data/biome_flags.json?url";
import materials from "../../lib/noita-telescope-vm/data/material_data.json?url";
import sceneMetadata from "../../lib/noita-telescope-vm/data/pixel_scene_meta.json?url";

// Both live renderers use the full-resolution scene painter for the Water Cave.
const sceneAtlases: Record<string, string> = {
  "material_atlas.bin": atlas,
  "edge_atlas.bin": edges,
  "material_atlas.json": layout,
};

export const fullPixelDataAssets: Record<string, string> = {
  ...sceneAtlases,
  "biome_flags.json": flags,
  "material_data.json": materials,
  "pixel_scene_meta.json": sceneMetadata,
};

// Vite rewrites new URL('../data/…', import.meta.url) to a hashed asset.
// Either spelling must share the original texture's cache entry.
const emitted = new Map(Object.entries(fullPixelDataAssets)
  .filter(([, url]) => !url.startsWith('data:'))
  .map(([name, url]) => [new URL(url, import.meta.url).href.split(/[?#]/, 1)[0], name]));

export function fullPixelDataName(url: string, fullPixels = true): string | undefined {
  let name = url.match(/(?:^|\/)data\/([^/?#]+)(?:[?#].*)?$/)?.[1];
  if (!name && !url.startsWith('data:')) {
    const path = url.split(/[?#]/, 1)[0];
    name = emitted.get(path.startsWith('/') ? new URL(path, import.meta.url).href : path);
  }
  const assets = fullPixels ? fullPixelDataAssets : sceneAtlases;
  return name && Object.hasOwn(assets, name) ? name : undefined;
}

export function fullPixelDataUrl(url: string, fullPixels = true): string | undefined {
  const name = fullPixelDataName(url, fullPixels);
  return name && fullPixelDataAssets[name];
}
