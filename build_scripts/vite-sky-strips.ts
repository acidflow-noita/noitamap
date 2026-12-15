import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gunzipSync, gzipSync, inflateSync } from 'node:zlib';
import type { Plugin } from 'vite';
import { skyStripLayout } from '../src/sky/matte-strips.ts';
import { skyCaptureMaps } from '../src/sky/modes.ts';
import { expandSkyCounts } from '../src/sky/matte-counts.ts';
import { coarseLevels } from '../src/sky/matte.ts';

const id = 'virtual:noitamap-sky-strips';
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('base64');

/** Of the 257 possible coverage counts for a 16 × 16 square, only 128
 * and 129 map to the same alpha. Consult the native mask for those ties. */
export function packSkyCounts(overview: ArrayBuffer, detail: Uint8Array) {
  const { strip, offset, directory } = skyStripLayout(overview);
  const source = new Uint8Array(overview);
  const tags = Buffer.alloc(strip.length * 256), partial: number[] = [];
  const bits = Uint8Array.from({ length: 256 }, (_, n) => n.toString(2).split('1').length - 1);
  for (let i = 0; i < strip.length; i++) {
    let mask: Uint8Array | undefined;
    for (let p = 0; p < 1024; p++) {
      const alpha = source[directory.length + i * coarseLevels + p];
      if (!alpha) continue;
      const tag = alpha === 255 ? 1 : 2;
      tags[i * 256 + (p >> 2)] |= tag << (2 * (p & 3));
      if (tag === 1) continue;
      let sum = alpha > 128 ? alpha + 1 : alpha;
      if (alpha === 128) {
        mask ??= inflateSync(detail.subarray(offset(i), offset(i + 1)));
        const origin = (p >> 5) * 16 * 64 + (p & 31) * 2;
        sum = 0;
        for (let j = origin; j < origin + 16 * 64; j += 64) sum += bits[mask[j]] + bits[mask[j + 1]];
        if (sum !== 128 && sum !== 129) throw Error('Sky samples disagree with the native silhouette');
      }
      partial.push(sum);
    }
  }
  const raw = Buffer.concat([directory, tags, Buffer.from(partial)]);
  const restored = expandSkyCounts(Uint8Array.from(raw).buffer, source.length);
  if (!Buffer.from(restored).equals(source)) throw Error('Reconstructed sky levels differ from the capture');
  return { gzip: gzipSync(raw, { level: 9 }), bytes: source.length, sha256: hash(source) };
}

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
        const bytes = Uint8Array.from(overview).buffer;
        const pack = packSkyStrips(bytes, fine);
        const counts = packSkyCounts(bytes, fine);
        const ref = this.emitFile({ type: 'asset', name: mode + '-matte-counts.bin', source: counts.gzip });
        const strips = pack.strips.map((part, i) => {
          if (!part) return 'null';
          const ref = this.emitFile({ type: 'asset', name: mode + '-matte-part-' + i + '.bin', source: part.gzip });
          return `[import.meta.ROLLUP_FILE_URL_${ref},"${part.sha256}"]`;
        });
        const compact = `[import.meta.ROLLUP_FILE_URL_${ref},${counts.bytes},"${counts.sha256}"]`;
        return `"${mode}":{directory:"${pack.directory}",counts:${compact},strips:[${strips.join(',')}]}`;
      }));
      return `export default {${entries.join(',')}}`;
    },
  };
}
