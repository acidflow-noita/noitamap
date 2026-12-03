import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';

/** Send compressed textures on the first visit while keeping the decoded cache compatible. */
export function packedTerrainTexturesPlugin(root: string) {
  const module = 'virtual:noitamap-packed-textures';
  let production = false;
  return {
    name: 'packed-terrain-textures',
    configResolved(this: void, config: { command: string }) { production = config.command === 'build'; },
    resolveId(this: void, id: string) { if (id === module) return '\0' + module; },
    async load(this: {
      addWatchFile(path: string): void;
      emitFile(asset: { type: 'asset'; name: string; source: Uint8Array }): string;
    }, id: string) {
      if (id !== '\0' + module) return;
      if (!production) return 'export default {}';
      const entries: string[] = [];
      for (const name of ['material_atlas.bin', 'edge_atlas.bin']) {
        const path = resolve(root, 'lib/noita-telescope-vm/data', name);
        this.addWatchFile(path);
        const bytes = await readFile(path);
        const asset = this.emitFile({ type: 'asset', name: name + '.gz', source: gzipSync(bytes, { level: 9 }) });
        entries.push(`${JSON.stringify(name)}:{url:import.meta.ROLLUP_FILE_URL_${asset},bytes:${bytes.length}}`);
      }
      return `export default {${entries.join(',')}}`;
    },
  } satisfies Plugin;
}
