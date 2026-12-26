import { PERM_CLASSIC, PERM_CUSTOM, MATERIAL_NAMES_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { engineBiomeForColor } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { GENERATOR_CONFIG, FILL_BIOME_MATERIALS } from 'noita-telescope-full-pixels/generator_config.js';
import { MATERIAL_COLOR_LOOKUP, MATERIAL_COLOR_CONVERSION, MATERIAL_WANG_COLORS } from 'noita-telescope-full-pixels/potion_config.js';
import { materialAlpha, getMaterialAtlas } from './terrain-material-atlas';
import { BIOME_BACKGROUND_COLORS, TILE_OVERLAY_COLORS, materialDisplayColor,
  sceneMaterialFillColorForBiome, terrainFillColorForBiome, channelDistance } from 'noita-telescope-full-pixels/image_processing.js';
import { appSettings } from 'noita-telescope-full-pixels/settings.js';
import { appendBand } from './scene-bands';
import { worldKernel, type WorldKernel } from './world-kernel';
import type { PaintedScene } from './terrain-scenes';

type Atlas = NonNullable<ReturnType<typeof getMaterialAtlas>>;
type Recipe = { color: number; entry: number };
const installed = new WeakMap<WorldKernel, { atlas: Atlas; recolor: boolean }>();
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

// Words are stored as R,G,B,A bytes in WebAssembly memory.
const rgba = (rgb: number, alpha: number) =>
  (alpha << 24) | ((rgb & 255) << 16) | (rgb & 0xff00) | ((rgb >>> 16) & 255);

function recipe(atlas: Atlas, name: string | undefined, fallback: number): Recipe {
  const known = !!name && MATERIAL_WANG_COLORS[name] !== undefined;
  return {
    color: known ? rgba(materialDisplayColor(name), materialAlpha(name)) : rgba(fallback, 255),
    entry: name ? atlas.entryByMaterial.get(name) ?? 0 : 0,
  };
}

function install(engine: WorldKernel, atlas: Atlas) {
  const prev = installed.get(engine);
  const recolor = !!appSettings.recolorMaterials;
  if (prev && prev.atlas === atlas && prev.recolor === recolor) return true;
  const { width, height, meta, data } = atlas;
  if (!(meta instanceof Uint16Array) || meta.length % 4 || !(data instanceof Uint8Array) ||
      data.byteLength !== width * height * 4 || data.byteLength > 64 * 1024 * 1024) return false;
  const lookup = new Map<number, string | undefined>();
  for (const [hex, name] of Object.entries(MATERIAL_COLOR_LOOKUP))
    lookup.set(parseInt(hex, 16) & 0xffffff, name as string);
  if (recolor) for (const rgb of Object.keys(MATERIAL_COLOR_CONVERSION))
    if (!lookup.has(+rgb)) lookup.set(+rgb, undefined);
  const words = new Uint32Array(lookup.size * 3);
  let i = 0;
  for (const [rgb, name] of lookup) {
    const p = recipe(atlas, name, recolor ? MATERIAL_COLOR_CONVERSION[rgb] ?? rgb : rgb);
    words[i++] = rgba(rgb, 0);
    words[i++] = p.color;
    words[i++] = p.entry;
  }
  const start = 512 + meta.byteLength;
  const bytes = start + words.byteLength + data.byteLength;
  const ptr = engine.input_ptr(bytes);
  if (!ptr) return false;
  const input = new Uint8Array(engine.memory.buffer, ptr, bytes);
  input.set(PERM_CLASSIC);
  input.set(PERM_CUSTOM, 256);
  input.set(new Uint8Array(meta.buffer, meta.byteOffset, meta.byteLength), 512);
  input.set(new Uint8Array(words.buffer), start);
  input.set(data, start + words.byteLength);
  if (engine.scene_atlas!(width, height, meta.length / 4, lookup.size) !== 1) return false;
  installed.set(engine, { atlas, recolor });
  return true;
}

function header(biome: string, atlas: Atlas) {
  const at = biome.indexOf('@');
  const main = at < 0 ? biome : biome.slice(0, at);
  const under = at < 0 ? '' : biome.slice(at + 1);
  const names = under ? [main, under] : [main];
  const keys = names.map(name => GENERATOR_CONFIG[name]).filter(Boolean).map(b => b.color & 0xffffff);
  const solid = keys.map(key => FILL_BIOME_MATERIALS[key]).find(m => m !== undefined);
  const density = keys.map(key => engineBiomeForColor(key)).find(b => b?.bands.length);
  const bands = density?.bands ?? [];
  if (bands.length > 8) return;
  const fields = [density?.setMin ?? 0, density?.setMax ?? 0];
  for (const band of bands) if (!appendBand(fields, band)) return;
  if (!fields.every(Number.isFinite)) return;

  // The overlay's original RGB beneath transparent FORCE AIR pixels is
  // retained too. The map always clears these cells, even in capsule art.
  let bg = BIOME_BACKGROUND_COLORS[main] ?? BIOME_BACKGROUND_COLORS[under] ?? 0;
  const base = (under ? terrainFillColorForBiome(under) : undefined) ?? terrainFillColorForBiome(main);
  if (base !== undefined && channelDistance(bg, base) <= 24) {
    const dark = (shift: number) => Math.round(((base >>> shift) & 255) * .45) << shift;
    bg = dark(16) | dark(8) | dark(0);
  }
  const flat = names.map(name => sceneMaterialFillColorForBiome(name) ?? TILE_OVERLAY_COLORS[name])
    .find(v => v !== undefined) ?? 0xff00ff;
  const fill = recipe(atlas, solid, flat);
  const start = 16 + fields.length * 8;
  const packet = new Uint8Array(start + bands.length * 24);
  const words = new Uint32Array(packet.buffer);
  words.set([rgba(bg, 0), fill.color, fill.entry]);
  new Float64Array(packet.buffer, 16, fields.length).set(fields);
  for (let i = 0; i < bands.length; i++) {
    const band = bands[i], offset = start + i * 24;
    const limits = band.limY ?? [-Infinity, Infinity];
    if (limits.length !== 2) return;
    const name = MATERIAL_NAMES_BY_ID[band.mat];
    const material = name ? recipe(atlas, name, flat) : fill;
    new Float64Array(packet.buffer, offset, 2).set(limits);
    words.set([material.color, material.entry], (offset + 16) / 4);
  }
  return { packet, count: bands.length };
}

/** The output is owned by the caller and survives
 * further kernel calls. Missing support falls back to the scalar oracle. */
export function paintNativeScene(raw: Uint8Array | Uint8ClampedArray, width: number, height: number,
  biome: string, x: number, y: number, engine = worldKernel()): PaintedScene | undefined {
  if (!littleEndian || !engine?.scene_atlas || !engine.scene_paint ||
      !Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > 500000 || Math.abs(y) > 500000 ||
      !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > 4096 || height > 4096 || width * height > 8_388_608 || raw.length !== 4 * width * height) return;
  try {
    const atlas = getMaterialAtlas();
    if (!atlas || !install(engine, atlas)) return;
    const table = header(biome, atlas);
    if (!table) return;
    const { packet, count } = table;
    // The largest authored scene is over six million cells. Row bands keep
    // the worker's persistent Wasm allocation bounded without changing world
    // coordinates or the way a later scene can overwrite its air mask.
    const rows = Math.floor(262144 / width);
    const pixels = new Uint8Array(raw.length);
    let airMask: Uint8Array | null = null;
    for (let row = 0; row < height; row += rows) {
      const h = Math.min(height - row, rows);
      const first = 4 * row * width, length = 4 * h * width;
      const size = packet.length + length;
      const ptr = engine.input_ptr(size);
      if (!ptr) return;
      const input = new Uint8Array(engine.memory.buffer, ptr, size);
      input.set(packet);
      input.set(raw.subarray(first, first + length), packet.length);
      const planes = engine.scene_paint(x, y + row, width, h, count);
      if (planes !== 1 && planes !== 2) return;
      const out = engine.output_ptr();
      if (!out || engine.output_len() !== planes * length) return;
      const bytes = new Uint8Array(engine.memory.buffer, out, planes * length);
      pixels.set(bytes.subarray(0, length), first);
      if (planes === 2) (airMask ??= new Uint8Array(raw.length)).set(bytes.subarray(length), first);
    }
    return { pixels, airMask };
  } catch { return; }
}
