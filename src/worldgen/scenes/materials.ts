/** Scene rules adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm.
 * MIT license in ../wands/LICENSE.txt. */
import { sceneColors, type Pixels, type Palette } from './tint';

type Textures = typeof import('../../telescope/scene-texture-entry');
type Recipe = { entry: number; color: number; alpha: number };
type Rules = {
  palette: Palette;
  config: Record<string, { color: number }>;
  fills: Record<number, string>;
  lookup: Record<string, string>;
  wang: Record<string, string>;
  display: (name: string) => number;
};

let loaded: Textures | undefined;
let pending: Promise<Textures | null> | undefined;

/** Keep the material atlas out of every scanner, including on archive recovery. */
export function initPixelSceneTextures() {
  return pending ??= import('../../telescope/scene-texture-entry').then(async modules => {
    await modules.atlas.initMaterialAtlas();
    return loaded = modules;
  }).catch(error => {
    pending = undefined;
    console.warn('[map] Scene textures unavailable', error);
    return null;
  });
}

/** Independent scalar path for callers with no native kernel, coordinates
 * outside its limits, and partial-detail renders. No bitmap or mip cache. */
export function createMaterialPainter({ palette, config, fills, lookup, wang, display }: Rules) {
  let index: Map<number, string> | undefined;
  function materialFor(rgb: number) {
    if (!index) {
      index = new Map();
      for (const [hex, name] of Object.entries(lookup)) index.set(parseInt(hex, 16) & 0xffffff, name);
    }
    return index.get(rgb);
  }

  return function texturePixelSceneForBiome(name: string, source: Pixels, width: number, height: number,
    biome: string, worldX: number, worldY: number, level = 0, modules = loaded) {
    const atlas = modules?.atlas.getMaterialAtlas();
    if (!modules || !atlas) throw Error('Missing scene textures');
    const { atlas: textures, bands } = modules;
    const paint = sceneColors(palette, name, biome);
    let density, fillName;
    for (const key of [paint.main, paint.under]) {
      if (!key || !config[key]) continue;
      const color = config[key].color & 0xffffff;
      fillName ??= fills[color];
      if (!density) {
        const row = bands.engineBiomeForColor(color);
        if (row?.bands.length) density = row;
      }
    }
    const recolor = palette.settings.recolorMaterials;
    const byName = new Map<string, Recipe>(), byId = new Map<number, Recipe>(), byColor = new Map<number, Recipe>();
    function recipe(material: string | undefined, fallback: number): Recipe {
      if (!material) return { entry: 0, color: fallback, alpha: 255 };
      let value = byName.get(material);
      if (value) return value;
      const entry = textures.materialAtlasEntry(atlas!, material);
      if (entry > 0 && level > 0) {
        const mean = textures.atlasEntryMean(atlas!, entry);
        value = { entry: 0, color: mean, alpha: mean >>> 24 };
      } else {
        const known = wang[material] !== undefined;
        value = { entry, color: known ? display(material) : fallback, alpha: known ? textures.materialAlpha(material) : 255 };
      }
      byName.set(material, value);
      return value;
    }
    const fill = recipe(fillName, paint.color);
    const pixels = new Uint8Array(source);
    let airMask: Uint8Array | null = null;
    const shift = Math.min(2, level), side = 1 << shift, half = side >>> 1;
    const cols = Math.ceil(width / side);
    const blocks = density && level > 0 ? new Int32Array(cols * Math.ceil(height / side)).fill(-2) : null;

    for (let localY = 0, i = 0; localY < height; localY++) {
      const y = worldY + localY;
      for (let localX = 0; localX < width; localX++, i += 4) {
        if (!pixels[i + 3]) continue;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
        const x = worldX + localX;
        let rgb = r << 16 | g << 8 | b;
        if (rgb === 66) {
          if (!paint.authored) (airMask ??= new Uint8Array(source.length))[i + 3] = 255;
          pixels[i] = paint.bg >>> 16;
          pixels[i + 1] = paint.bg >>> 8;
          pixels[i + 2] = paint.bg;
          pixels[i + 3] = paint.authored;
          continue;
        }

        let selected = fill;
        if (r && r === g && g === b) {
          if (density) {
            let id: number;
            if (blocks) {
              const bx = localX >> shift, by = localY >> shift, cell = by * cols + bx;
              id = blocks[cell];
              if (id === -2) {
                const sx = worldX + bx * side + half, sy = worldY + by * side + half;
                id = blocks[cell] = bands.selectComponentForCell(density, sx, sy, bands.computeMaterialNoiseDensity(sx, sy, 1));
              }
            } else id = bands.selectComponentForCell(density, x, y, bands.computeMaterialNoiseDensity(x, y, 1));
            if (id < 0) {
              pixels[i + 3] = 0;
              (airMask ??= new Uint8Array(source.length))[i + 3] = 255;
              continue;
            }
            let chosen = byId.get(id);
            if (!chosen) {
              const material = bands.materialNameForId(id);
              chosen = material ? recipe(material, paint.color) : fill;
              byId.set(id, chosen);
            }
            selected = chosen;
          }
        } else {
          let chosen = byColor.get(rgb);
          if (!chosen) {
            const fallback = recolor ? palette.convert[rgb] ?? rgb : rgb;
            byColor.set(rgb, chosen = recipe(materialFor(rgb), fallback));
          }
          selected = chosen;
        }
        let alpha = selected.alpha;
        if (selected.entry > 0) {
          rgb = textures.materialTexelRGBA(atlas, selected.entry, x, y);
          if (rgb < 0) { pixels[i + 3] = 0; continue; }
          alpha = rgb >>> 24;
        } else rgb = selected.color;
        pixels[i] = rgb >>> 16;
        pixels[i + 1] = rgb >>> 8;
        pixels[i + 2] = rgb;
        if (alpha < 255) {
          pixels[i + 3] = alpha;
          (airMask ??= new Uint8Array(source.length))[i + 3] = 255;
        }
      }
    }
    return { pixels, airMask };
  };
}
