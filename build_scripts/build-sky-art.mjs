// Prepare exactly the native texels the sky painter reads. All PNG decoding
// and palette extraction happen here, once per artwork revision.
import { readFile, writeFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { readSkyPalette, spriteFiles } from '../src/sky/parallax.ts';
import { decodePngToRgba } from '../src/telescope/png-decode.ts';

const data = await JSZip.loadAsync(await readFile(new URL('../public/data.zip', import.meta.url)));
function artwork(name) {
  const entry = data.file('data/weather_gfx/' + name);
  if (!entry) throw new Error('Missing panorama artwork: ' + name);
  return entry.async('arraybuffer');
}
const palette = readSkyPalette(await artwork('parallax_colors.bmp'));
const planes = [palette], sprites = [];
for (const [id, name] of spriteFiles) {
  const { data: rgba, width, height } = decodePngToRgba(await artwork(name + '.png'));
  const alpha = new Uint8Array(width * height);
  for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3];
  const hasColor = id === 1;
  sprites.push({ id, width, height, hasColor });
  planes.push(alpha);
  if (hasColor) planes.push(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength));
}
const biomes = {};
for (const [name, file] of Object.entries({ barren: 'barren', potion_mimics: 'potion_mimics', darkness: 'darkness', boss: 'boss_sky' })) {
  const entry = data.file('data/biome_impl/static_tile/biome_' + file + '.xml');
  if (!entry) throw new Error('Missing sky biome: ' + file);
  const topology = (await entry.async('string')).match(/<Topology\b[^>]*>/)?.[0];
  if (!topology) throw new Error('Missing sky biome topology: ' + file);
  const attributes = new Map(Array.from(topology.matchAll(/\b(\w+)\s*=\s*"([^"]*)"/g), m => [m[1], m[2]]));
  // Field names and defaults in BiomeTopology (0x48b5e3, 0x49af46).
  // WorldState uses a different spelling for its own sunset field.
  biomes[name] = {
    gradientAlpha: Number(attributes.get('gradient_sky_alpha_target_mod') ?? 0),
    sunsetAlpha: Number(attributes.get('sunset_alpha_target') ?? 1),
    clouds: Number(attributes.get('rain_target_mod') ?? 0),
    fog: Number(attributes.get('fog_target_mod') ?? 0),
  };
}
// Pack the real regular biome map and only the surface modifiers applied by
// the game scripts. Both weather variants share a single byte per map cell.
const registry = (await data.file('data/biome/_biomes_all.xml').async('string')).replace(/<!--[\s\S]*?-->/g, '');
const mapPath = registry.match(/\bbiome_image_map="([^"]+)"/)[1];
const offsetY = Number(registry.match(/\bbiome_offset_y="(\d+)"/)[1]);
const map = decodePngToRgba(await data.file(mapPath).async('arraybuffer'));
const lua = async file => (await data.file('data/scripts/' + file + '.lua').async('string')).replace(/--[^\n]*/g, '');
const modifiers = await lua('biome_modifiers');
const weather = (await lua('init')).match(/\bif snows then\b([\s\S]+?)\belseif rains then\b/)[1];
const tags = ['FREEZING', 'HOT', 'FREEZING_COSMETIC'];
const targets = [[1, 1, 1, 0]];
for (const tag of tags) {
  const block = modifiers.split(new RegExp('\\bid\\s*=\\s*"' + tag + '"'))[1]?.split(/\bid\s*=\s*"/)[0];
  const fields = new Map(Array.from((block ?? '').matchAll(/BiomeSetValue\(\s*biome_filename,\s*"color_grading_(\w+)",\s*([\d.]+)\s*\)/g),
    m => [m[1], Number(m[2])]));
  if (fields.size !== 4) throw new Error('Missing color grade for ' + tag);
  targets.push(['r', 'g', 'b', 'grayscale'].map(ch => fields.get(ch)));
}
const surface = modifiers.match(/function get_modifier_mappings\(\)([\s\S]+?)function init_biome_modifiers/)[1];
function surfaceGrades(src) {
  const grades = new Map();
  for (const [, biome, tag] of src.matchAll(/(?:apply|set)_modifier_if_has_none\(\s*"(\w+)",\s*"(FREEZING|HOT)"\s*\)/g))
    grades.set(biome, tags.indexOf(tag) + 1);
  for (const [, biome] of src.matchAll(/result\["(\w+)"\]\s*=\s*biome_modifier_cosmetic_freeze/g))
    grades.set(biome, tags.indexOf('FREEZING_COSMETIC') + 1);
  for (const [, biome] of src.matchAll(/apply_modifier_from_data\(\s*"(\w+)",\s*biome_modifier_cosmetic_freeze\s*\)/g))
    grades.set(biome, tags.indexOf('FREEZING_COSMETIC') + 1);
  return grades;
}
const dry = surfaceGrades(surface), snow = surfaceGrades(weather), codes = new Map();
for (const [tag] of registry.matchAll(/<Biome\b[^>]*>/g)) {
  const biome = tag.match(/biome_filename="[^"]*\/([^/"]+)\.xml"/)[1];
  const color = parseInt(tag.match(/\bcolor="([a-fA-F0-9]+)"/)[1], 16) & 0xffffff;
  const base = dry.get(biome) ?? 0;
  codes.set(color, base | ((snow.get(biome) ?? base) << 4));
}
function gradeCells(map) {
  return Uint8Array.from({ length: map.width * map.height }, (_, i) => {
    const p = i * 4;
    return codes.get(map.data[p] << 16 | map.data[p + 1] << 8 | map.data[p + 2]) ?? 0;
  });
}
planes.push(gradeCells(map));
const grading = { width: map.width, height: map.height, offsetY, targets };
const modeGrades = {};
const ng = await data.file('data/biome_impl/biome_map_newgame_plus.png').async('arraybuffer');
const nightmare = await readFile(new URL('../lib/noita-telescope-vm/data/biome_maps/biome_map_nightmare.png', import.meta.url));
for (const [mode, png] of [['ng-plus', ng], ['nightmare', Uint8Array.from(nightmare).buffer]]) {
  const layout = decodePngToRgba(png);
  if (layout.width !== 64 || layout.height !== 48) throw Error('Unexpected sky biome dimensions: ' + mode);
  modeGrades[mode] = { width: layout.width, height: layout.height };
  planes.push(gradeCells(layout));
}
const index = Buffer.from(JSON.stringify({ sprites, biomes, grading, modeGrades }));
const length = Buffer.alloc(4);
length.writeUInt32LE(index.length);
await writeFile(new URL('../src/sky/sky-art.bin', import.meta.url),
  gzipSync(Buffer.concat([length, index, ...planes]), { level: 9 }));
