import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import JSZip from 'jszip';
import { liquidMaterialIds } from '../src/liquids/materials.ts';
import { cellGlowColor } from '../src/portals/suns/runtime/material-glow.mjs';
import { MATERIAL_NAMES_BY_ID, MATERIAL_FLAT_ALPHA_BY_ID, WANG_COLOR_TO_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';

// A scene opened in the browser needs only this table, not the entire game archive or texture atlas.
const root = resolve(import.meta.dirname, '..');
const assets = resolve(root, 'lib/noita-telescope-vm/data');
const archive = await JSZip.loadAsync(await readFile(resolve(root, 'public/data.zip')));
const ids = liquidMaterialIds(await archive.file('data/materials.xml')!.async('string'), MATERIAL_NAMES_BY_ID);
const materials: { name: string; texture?: string }[] = JSON.parse(await readFile(resolve(assets, 'material_data.json'), 'utf8'));
const textures = new Map(materials.map(m => [m.name, m.texture]));
const layout = JSON.parse(await readFile(resolve(assets, 'material_atlas.json'), 'utf8'));
const atlas = await readFile(resolve(assets, 'material_atlas.bin'));
if (atlas.length !== layout.width * layout.height * 4) throw Error('Invalid material atlas dimensions');
const flat = [];
for (const [color, id] of WANG_COLOR_TO_ID) {
  if (!ids.has(id)) continue;
  let alpha = MATERIAL_FLAT_ALPHA_BY_ID[id];
  const texture = textures.get(MATERIAL_NAMES_BY_ID[id]);
  const rect = texture && layout.textures[texture];
  if (rect) {
    const [left, top, width, height] = rect;
    let sum = 0;
    for (let y = top; y < top + height; y++)
      for (let x = left; x < left + width; x++) sum += atlas[(y * layout.width + x) * 4 + 3];
    alpha = Math.round(sum / (width * height));
  }
  if (alpha < 255) flat.push([color, alpha]);
}
// Marker placement needs the material colors without loading the entire
// Telescope data bundle. Keep this table independent of scene artwork.
const contacts = WANG_COLOR_TO_ID.filter(([, id]) => id > 0)
  .map(([color, id]) => ids.has(id) ? -color : color);
// The game classifies both cloud platforms as gases and many walls as
// static liquids. Keep only the collision flags needed by loose cards.
const cells = JSON.parse(await readFile(resolve(root, 'public/assets/full_materials.json'), 'utf8'));
const spellSupports: number[] = [];
// Index zero is unreadable terrain. Other codes are material ID + 1.
// Keep temporary, sticky and levitating cells out of the preview.
const movement = [0];
const emissions: number[] = [];
function motionOf(cell: typeof cells[number]) {
  if (cell.id === 'air') return 1;
  if (cell.cell_type === 'solid' || (cell.cell_type === 'liquid' && cell.liquid_static === true)) return 2;
  if (cell.cell_type !== 'liquid' || cell.liquid_static !== false || cell.liquid_slime !== false ||
      cell.liquid_sticks_to_ceiling !== 0 || cell.lifetime !== 0 || cell.is_just_particle_fx !== false ||
      !Number.isFinite(cell.liquid_gravity) || cell.liquid_gravity <= 0) return 0;
  if (cell.type === 'Powder' && cell.liquid_sand === true) return 3;
  if (cell.type === 'Liquid' && cell.liquid_sand === false) return 4;
  return 0;
}
for (const [id, name] of MATERIAL_NAMES_BY_ID.entries()) {
  const cell = cells[id];
  if (cell?.id !== name) throw Error('Material order changed at ' + name);
  movement.push(motionOf(cell));
  if (ids.has(id) && cell.cell_type === 'liquid' && !cell.liquid_sand && cell.gfx_glow > 0) {
    const color = parseInt(cell.gfx_glow_color ?? cell.graphics.color, 16);
    const rgb = cellGlowColor(color, cell.gfx_glow) & 0xffffff;
    if (rgb) emissions.push(id, rgb);
  }
  if (cell.platform_type > 0 || cell.cell_type === 'solid' || cell.liquid_sand) spellSupports.push(id);
}
for (const [file, data] of [
  ['scene-liquid-palette.json', { ids: [...ids], flat }],
  ['scene-contact-materials.json', contacts],
  ['spell-supports.json', spellSupports],
  ['material-movement.json', movement],
  ['liquid-emission.json', emissions],
] as const) {
  const output = resolve(root, 'src/telescope', file);
  const contents = JSON.stringify(data) + '\n';
  if (process.argv.includes('--check')) {
    if (await readFile(output, 'utf8') !== contents) throw Error('Regenerate ' + file);
  } else await writeFile(output, contents);
}
