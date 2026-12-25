import { getZip } from '../data-archive';
import { decodePngToRgba, type RawImageData } from './png-decode';

/** Match the marker builder when a card loads its PNG before the atlas.
 * For Saha the first frame starts one row down in a two-frame sheet. */
export async function readWandFrame(sprite: string): Promise<RawImageData | null> {
  const name = sprite.replace(/\.(png|xml)$/, '');
  const paths = [`data/items_gfx/wands/${name}.png`, `data/items_gfx/${name}.png`];
  if (name.startsWith('data/')) paths.push(`${name}.png`);
  if (name.includes('/')) {
    const base = name.slice(name.lastIndexOf('/') + 1);
    paths.push(`data/items_gfx/wands/${base}.png`, `data/items_gfx/${base}.png`);
  }
  const zip = await getZip('main', true, paths);
  if (!zip) return null;
  const file = paths.map(path => zip.file(path)).find(file => file);
  if (!file) return null;
  const image = decodePngToRgba(await file.async('arraybuffer'));
  const xml = zip.file(file.name.replace(/\.png$/, '.xml'));
  if (!xml) return image;

  const root = new DOMParser().parseFromString(await xml.async('string'), 'text/xml').documentElement;
  const animations = Array.from(root.getElementsByTagName('RectAnimation'));
  const frame = animations.find(a => a.getAttribute('name') === root.getAttribute('default_animation')) ?? animations[0];
  if (!frame || Number(frame.getAttribute('frame_count')) <= 1) return image;
  const x = Number(frame.getAttribute('pos_x')), y = Number(frame.getAttribute('pos_y'));
  const width = Number(frame.getAttribute('frame_width')), height = Number(frame.getAttribute('frame_height'));
  if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > image.width || y + height > image.height) return image;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const start = ((y + row) * image.width + x) * 4;
    data.set(image.data.subarray(start, start + width * 4), row * width * 4);
  }
  return { data, width, height };
}
