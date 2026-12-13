import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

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
        const asset = this.emitFile({ type: 'asset', name: name + '.gz', source: gzipSync(bytes, { level: 9 }) });
        entries.push(`${JSON.stringify(name)}:{url:import.meta.ROLLUP_FILE_URL_${asset},bytes:${bytes.length}}`);
      }
      return `export default {${entries.join(',')}}`;
    },
  } satisfies Plugin;
}
