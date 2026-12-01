import JSZip from 'jszip';
import { decodePngToRgba } from '../telescope/png-decode';
import { createSkyPainter, readSkyPalette, spriteFiles, type SkySprite } from './parallax';
import type { StartingSky } from './start-state';

export async function painterFromArchive(bytes: ArrayBuffer, state: StartingSky) {
  const catalog = await JSZip.loadAsync(bytes);
  function file(name: string) {
    const entry = catalog.file(name);
    if (!entry) throw new Error('Missing sky artwork: ' + name);
    return entry.async('arraybuffer');
  }
  const sprites = new Map<number, SkySprite>();
  const palette = readSkyPalette(await file('parallax_colors.bmp'));
  for (const [id, name] of spriteFiles) {
    if (id >= 8 && state.clouds * 0.6 < 1 / 255) continue;
    const { data, width, height } = decodePngToRgba(await file(name + '.png'));
    const alpha = new Uint8Array(width * height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = data[4 * i + 3];
    sprites.set(id, { width, height, alpha });
  }
  return createSkyPainter({ palette, sprites }, state);
}
