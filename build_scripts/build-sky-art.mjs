// Extract the panorama from the map's existing data pack so a baked Daily
// visit can display it without downloading the entire terrain archive.
import { readFile, writeFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { spriteFiles } from '../src/sky/parallax.ts';

const data = await JSZip.loadAsync(await readFile(new URL('../public/data.zip', import.meta.url)));
const sky = new JSZip();
for (const name of ['parallax_colors.bmp', ...spriteFiles.map(([, stem]) => stem + '.png')]) {
  const entry = data.file('data/weather_gfx/' + name);
  if (!entry) throw new Error('Missing panorama artwork: ' + name);
  sky.file(name, await entry.async('nodebuffer'), { date: new Date('1980-01-01T00:00:00Z') });
}
await writeFile(new URL('../src/sky/sky-art.zip', import.meta.url),
  await sky.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } }));
