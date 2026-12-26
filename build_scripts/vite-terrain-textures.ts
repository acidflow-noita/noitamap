import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { constants, gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

interface AtlasLayout {
  width: number;
  height: number;
  textures: Record<string, number[]>;
}

/** One immutable word per material texture. Match the VM's sorted entry
 * order, alpha-weighted RGB and independently rounded mean alpha. */
export function textureMeans(bytes: Uint8Array, { width, height, textures }: AtlasLayout) {
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0) || bytes.length !== width * height * 4)
    throw Error('Invalid material atlas dimensions');
  return Object.keys(textures).sort().map(file => {
    const [x, y, w, h] = textures[file];
    if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 1 || h < 1 || x + w > width || y + h > height)
      throw Error('Invalid material atlas rectangle: ' + file);
    let r = 0, g = 0, b = 0, sum = 0;
    for (let row = y; row < y + h; row++) {
      let i = (row * width + x) * 4;
      for (let col = 0; col < w; col++, i += 4) {
        const a = bytes[i + 3];
        r += bytes[i] * a; g += bytes[i + 1] * a; b += bytes[i + 2] * a; sum += a;
      }
    }
    if (!sum) return 0;
    return (Math.round(sum / (w * h)) << 24 | Math.round(r / sum) << 16 |
      Math.round(g / sum) << 8 | Math.round(b / sum)) >>> 0;
  });
}

/** Use the existing two-plane format. With a separate, 256-aligned palette
 * per texture, recolored copies share low-byte patterns, and most high bytes
 * are constant across a sprite. Keep every RGBA word, including transparent
 * colors and every pixel outside the rectangles. */
export function packTextureAtlas(bytes: Buffer, layout?: AtlasLayout) {
  if (!bytes.length || bytes.length % 4) return;
  const pixels = bytes.length / 4;
  const regions = layout ? Object.values(layout.textures).sort((a, b) => a[1] - b[1] || a[0] - b[0]) : [];
  if (regions.length > 255) return;
  // The final region covers padding, or the entire unpartitioned edge atlas.
  const region = new Uint8Array(pixels).fill(regions.length);
  if (layout) {
    const { width, height } = layout;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 || width * height !== pixels) return;
    for (const [id, [x, y, w, h]] of regions.entries()) {
      if (![x, y, w, h].every(Number.isInteger) || x < 0 || y < 0 || w < 1 || h < 1 || x + w > width || y + h > height) return;
      for (let row = y; row < y + h; row++) region.fill(id, row * width + x, row * width + x + w);
    }
  }

  const tables = Array.from({ length: regions.length + 1 }, () => new Map<number, number>());
  for (let i = 0; i < pixels; i++) {
    const color = bytes.readUInt32LE(i * 4), table = tables[region[i]];
    table.set(color, (table.get(color) ?? 0) + 1);
  }
  const palette = Buffer.alloc(65536 * 4), used = new Uint8Array(65536);
  let count = 0;
  for (const table of tables) {
    const start = Math.ceil(count / 256) * 256;
    const colors = new Map<number, number>();
    // Assign small low bytes to common texels in each texture. The material
    // atlas has many identical RGB values behind different alpha values.
    // Leave them in the same low byte, using high bytes for their variants.
    for (const [color] of [...table].sort((a, b) => b[1] - a[1])) {
      const key = layout ? color & 0xffffff : color;
      let index = colors.get(key);
      if (index === undefined) colors.set(key, index = start + colors.size);
      while (used[index]) index += 256;
      if (index >= used.length) return;
      used[index] = 1;
      table.set(color, index);
      palette.writeUInt32LE(color, index * 4);
      count = Math.max(count, index + 1);
    }
  }
  const indices = Buffer.alloc(pixels * 2);
  for (let i = 0; i < pixels; i++) {
    const index = tables[region[i]].get(bytes.readUInt32LE(i * 4))!;
    indices[i] = index;
    indices[i + pixels] = index >>> 8;
  }
  return { count, indexed: Buffer.concat([palette.subarray(0, count * 4), indices]) };
}

/** Keep original textures for browsers without native gzip and interrupted deployments. */
export function packedTerrainTexturesPlugin(root: string) {
  const terrain = 'virtual:noitamap-packed-textures', effects = 'virtual:noitamap-packed-effects';
  let production = false;
  return {
    name: 'packed-terrain-textures',
    configResolved(this: void, config: { command: string }) { production = config.command === 'build'; },
    resolveId(this: void, id: string) { if (id === terrain || id === effects) return '\0' + id; },
    async load(this: {
      addWatchFile(path: string): void;
      emitFile(asset: { type: 'asset'; name: string; source: Uint8Array }): string;
    }, id: string) {
      if (id !== '\0' + terrain && id !== '\0' + effects) return;
      if (!production) return 'export default {}';
      const entries: string[] = [];
      // Importing the small portal renderer must never load Telescope.
      const paths: Record<string, string> = id === '\0' + terrain ? {
        'material_atlas.bin': 'lib/noita-telescope-vm/data/material_atlas.bin',
        'edge_atlas.bin': 'lib/noita-telescope-vm/data/edge_atlas.bin',
      } : {
        'portal-effects.bin': 'src/portals/assets/effects.bin',
        'sun-effects.bin': 'src/portals/suns/effects.bin',
      };
      for (const [name, file] of Object.entries(paths)) {
        const path = resolve(root, file);
        this.addWatchFile(path);
        const bytes = await readFile(path);
        let source = gzipSync(bytes, { level: 9 }), metadata = '';
        let layout: AtlasLayout | undefined;
        if (name === 'material_atlas.bin') {
          const path = resolve(root, 'lib/noita-telescope-vm/data/material_atlas.json');
          this.addWatchFile(path);
          layout = JSON.parse(await readFile(path, 'utf8'));
        }
        const atlas = id === '\0' + terrain ? packTextureAtlas(bytes, layout) : undefined;
        if (atlas) {
          // Smaller deflate blocks adapt to different local palettes.
          const indexed = gzipSync(atlas.indexed, layout
            ? { level: 9, memLevel: 6, strategy: constants.Z_FILTERED }
            : { level: 9, memLevel: 4 });
          if (indexed.length < source.length) {
            source = indexed;
            metadata = `,palette:${atlas.count}`;
          }
        }
        if (layout) metadata += `,means:${JSON.stringify(textureMeans(bytes, layout))}`;
        const asset = this.emitFile({ type: 'asset', name: name + '.gz', source });
        entries.push(`${JSON.stringify(name)}:{url:import.meta.ROLLUP_FILE_URL_${asset},bytes:${bytes.length}${metadata}}`);
      }
      return `export default {${entries.join(',')}}`;
    },
  } satisfies Plugin;
}
