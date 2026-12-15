import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Plugin } from 'vite';
import { skyStripLayout } from '../src/sky/matte-strips.ts';
import { skyCaptureMaps } from '../src/sky/modes.ts';

const id = 'virtual:noitamap-sky-strips';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64');

export function packSkyStrips(overview: ArrayBuffer, detail: Uint8Array) {
  const { strip, position, offset, sizes, directory } = skyStripLayout(overview);
  if (detail.length !== offset(strip.length)) throw Error('Incomplete sky detail archive');
  const parts = Array.from(sizes, size => Buffer.alloc(size));
  for (let i = 0; i < strip.length; i++)
    parts[strip[i]].set(detail.subarray(offset(i), offset(i + 1)), position[i]);
  return {
    directory: hash(directory),
    strips: parts.map(bytes => bytes.length ? { sha256: hash(bytes), gzip: gzipSync(bytes, { level: 9 }) } : null),
  };
}

/** Leave the original captures in place for native tools and for recovery
 * when a browser cannot read an individual strip. */
export function skyStripsPlugin(root: string): Plugin {
  let production = false;
  return {
    name: 'sky-strips',
    configResolved(config) { production = config.command === 'build'; },
    resolveId(name) { if (name === id) return '\0' + name; },
    async load(name) {
      if (name !== '\0' + id) return;
      if (!production) return 'export default {}';
      const entries = await Promise.all(Object.keys(skyCaptureMaps).map(async mode => {
        const base = resolve(root, 'src/sky', mode + '-matte');
        const [overview, fine] = await Promise.all(['.bin', '-fine.bin'].map(async suffix => {
          const path = base + suffix;
          this.addWatchFile(path);
          return gunzipSync(await readFile(path));
        }));
        const pack = packSkyStrips(Uint8Array.from(overview).buffer, fine);
        const strips = pack.strips.map((part, i) => {
          if (!part) return 'null';
          const ref = this.emitFile({ type: 'asset', name: mode + '-matte-part-' + i + '.bin', source: part.gzip });
          return `[import.meta.ROLLUP_FILE_URL_${ref},"${part.sha256}"]`;
        });
        return `"${mode}":{directory:"${pack.directory}",strips:[${strips.join(',')}]}`;
      }));
      return `export default {${entries.join(',')}}`;
    },
  };
}
