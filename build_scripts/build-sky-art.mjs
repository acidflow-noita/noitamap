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
const index = Buffer.from(JSON.stringify({ sprites, biomes }));
const length = Buffer.alloc(4);
length.writeUInt32LE(index.length);
await writeFile(new URL('../src/sky/sky-art.bin', import.meta.url),
  gzipSync(Buffer.concat([length, index, ...planes]), { level: 9 }));
