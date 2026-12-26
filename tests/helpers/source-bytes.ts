import { readFileSync } from 'node:fs';

/** Reviewed hashes refer to the Git blobs. A Windows checkout may convert
 * line endings in the Telescope submodules. Never normalize binary assets. */
export function sourceBytes(path: string) {
  const bytes = readFileSync(new URL(`../../${path}`, import.meta.url));
  return path.startsWith('lib/noita-telescope') && /\.(?:m?js|json|lua|xml|csv)$/.test(path)
    ? Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n')) : bytes;
}
