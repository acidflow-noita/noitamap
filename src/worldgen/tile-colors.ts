/** Adapted from noita-telescope, copyright 2026 Lymm, MIT.
 * See ../telescope/starting-equipment/LICENSE.txt. */
export type Packed = Record<string, [width: number, height: number, slots: number, bytes: string]>;

const base = 'data/biome_impl/biome_map';
const rgb = (bytes: string, i: number) =>
  (bytes.charCodeAt(i) << 16) | (bytes.charCodeAt(i + 1) << 8) | bytes.charCodeAt(i + 2);

/** The build records the winner of each RGB key in base palette order.
 * Read only those prefixes. No bitmap, full image, or asynchronous loader
 * is needed on import. The two editions can still edit their own tables. */
export function biomePalettes(templates: Packed, names: Record<number, string>) {
  const count = templates[base + '.png'][2];
  function palette(suffix: string, expected: number) {
    const source = templates[base + suffix + '.png'];
    if (!source || source[2] !== expected || count < 1 || count > 256) throw Error('Invalid biome palette');
    const bytes = atob(source[3].slice(0, Math.ceil(count * 4 / 3) * 4));
    if (bytes.length < count * 4) throw Error('Truncated biome palette');
    return bytes;
  }
  const input = palette('', count);
  const background = palette('_background', -count);
  const foreground = palette('_foreground', -count);
  const BIOME_BACKGROUND_COLORS: Record<string, number> = {}, TILE_OVERLAY_COLORS: Record<string, number> = {};
  const BIOME_COLOR_LOOKUP: Record<number, number> = {}, TILE_FOREGROUND_COLORS: Record<number, number> = {};
  for (let i = 0; i < count * 4; i += 4) {
    const color = rgb(input, i), name = names[color];
    const bg = BIOME_COLOR_LOOKUP[color] = rgb(background, i);
    const fg = TILE_FOREGROUND_COLORS[color] = rgb(foreground, i);
    if (name) {
      BIOME_BACKGROUND_COLORS[name] = bg;
      TILE_OVERLAY_COLORS[name] = fg;
    }
  }
  for (const table of [BIOME_BACKGROUND_COLORS, TILE_OVERLAY_COLORS]) {
    table.temple_altar_right_snowcave = 0x4e4132;
    table.temple_altar_right_snowcastle = 0x4e4133;
  }
  for (const table of [BIOME_COLOR_LOOKUP, TILE_FOREGROUND_COLORS]) {
    table[0x93cb4f] = 0x4e4132;
    table[0x93cb5a] = 0x4e4133;
    table[0x42244d] = table[0x5f8fab] = 0x2b1914;
    table[0x24888a] = table[0x18d6d6] = 0x454341;
    table[0xd6d8e3] = 0x0f121c;
    table[0xcc9944] = 0x201a14;
    table[0x157cb5] = table[0x57dace] = table[0x3d3e41] = 0x1d1714;
  }
  return { BIOME_BACKGROUND_COLORS, BIOME_COLOR_LOOKUP, TILE_OVERLAY_COLORS, TILE_FOREGROUND_COLORS };
}

export function makeBlackTransparent(pixels: Uint8ClampedArray | Uint8Array) {
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (!(pixels[i] | pixels[i + 1] | pixels[i + 2])) pixels[i + 3] = 0;
  }
}

export function channelDistance(a: number, b: number) {
  return Math.max(Math.abs((a & 255) - (b & 255)), Math.abs((a >> 8 & 255) - (b >> 8 & 255)),
    Math.abs((a >> 16 & 255) - (b >> 16 & 255)));
}
