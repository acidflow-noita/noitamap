/** Rebuild the two locked quest foregrounds from Noita's spliced scenes. */
import { readFile, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { encode } from 'fast-png';
import { decodePngToRgba } from '../src/telescope/png-decode.ts';

const root = new URL('../', import.meta.url);
const archive = await JSZip.loadAsync(await readFile(new URL('public/data.zip', root)));
const materials = JSON.parse(await readFile(new URL('public/assets/full_materials.json', root), 'utf8'));
async function native(name: string) {
  const file = archive.file(`data/biome_impl/spliced/${name}.png`);
  if (!file) throw Error(`Missing native scene: ${name}`);
  return file.async('nodebuffer');
}
const destination = (name: string) => new URL(`src/portals/suns/${name}.png`, root);
// Every occupied upper Moon cell has opaque authored visual art.
await writeFile(destination('moon'), await native('moon_visual'));
const [background, visual, material] = await Promise.all(
  ['moon_dark_background', 'moon_dark_visual', 'moon_dark'].map(async name => {
    const bytes = await native(name);
    return decodePngToRgba(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
  }),
);
const { width, height, data } = background;
if (width !== 512 || height !== 512 || visual.width !== width || visual.height !== height ||
    material.width !== width || material.height !== height) throw Error('Unexpected native Dark Moon dimensions');
const blood = materials.find((entry: { id: string }) => entry.id === 'blood');
if (!blood?.wang_color || !blood.graphics?.color) throw Error('Missing native blood material');
const marker = parseInt(blood.wang_color.slice(2), 16);
const color = parseInt(blood.graphics.color, 16);
const alpha = (color >>> 24) / 255;
for (let i = 0; i < data.length; i += 4) {
  if (visual.data[i + 3] === 255) {
    data.set(visual.data.subarray(i, i + 4), i);
    continue;
  }
  if (material.data[i + 3] && (material.data[i] << 16 | material.data[i + 1] << 8 | material.data[i + 2]) === marker) {
    // All blood cells lie over the opaque authored cave wall. Force-air cells
    // keep the wall where present and stay transparent outside its outline.
    if (data[i + 3] !== 255) throw Error('Dark Moon blood outside the native backdrop');
    for (let c = 0; c < 3; c++) data[i + c] = Math.round(((color >>> (16 - 8 * c)) & 255) * alpha + data[i + c] * (1 - alpha));
  }
}
await writeFile(destination('dark-moon'), encode({ width, height, channels: 4, depth: 8, data }));
