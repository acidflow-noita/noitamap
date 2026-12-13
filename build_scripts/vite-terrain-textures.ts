import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

/** The RGB under a transparent material texel is meaningful to the engine.
 * Index the complete pixel. Preserve the low byte across alpha variants so
 * the two byte planes compress independently. */
export function packTextureAtlas(bytes: Buffer) {
  if (!bytes.length || bytes.length % 4) return;
  const pixels = bytes.length / 4, indices = Buffer.alloc(pixels * 2);
  const palette = Buffer.alloc(65536 * 4), used = new Uint8Array(65536);
  const colors = new Map<number, number>(), rgb = new Map<number, number>();
  let count = 0;
  for (let i = 0; i < pixels; i++) {
    const color = bytes.readUInt32LE(i * 4);
    let index = colors.get(color);
    if (index === undefined) {
      const value = color & 0xffffff;
      index = rgb.get(value);
      if (index === undefined) rgb.set(value, index = rgb.size);
      while (used[index]) index += 256;
      if (index >= used.length) return;
      used[index] = 1;
      colors.set(color, index);
      palette.writeUInt32LE(color, index * 4);
      count = Math.max(count, index + 1);
    }
    indices[i] = index;
    indices[i + pixels] = index >>> 8;
  }
  const indexed = Buffer.concat([palette.subarray(0, count * 4), indices]);
  return { count, indexed };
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
        const atlas = name === 'material_atlas.bin' ? packTextureAtlas(bytes) : undefined;
        if (atlas) {
          const indexed = gzipSync(atlas.indexed, { level: 7 });
          if (indexed.length < source.length) {
            source = indexed;
            metadata = `,palette:${atlas.count}`;
          }
        }
        const asset = this.emitFile({ type: 'asset', name: name + '.gz', source });
        entries.push(`${JSON.stringify(name)}:{url:import.meta.ROLLUP_FILE_URL_${asset},bytes:${bytes.length}${metadata}}`);
      }
      return `export default {${entries.join(',')}}`;
    },
  } satisfies Plugin;
}
