import { skyDirectory } from './matte.ts';
import { expandSkyCounts } from './matte-counts.ts';

const columnsPerStrip = 8;
export interface SkyStripIndex {
  directory: string;
  counts?: [url: string, bytes: number, sha256: string];
  strips: ([url: string, sha256: string] | null)[];
}

/** Keep each deflated record intact. The build and worker derive identical
 * byte ranges from SKM2, so the worker needs no second list of records. */
export function skyStripLayout(buffer: ArrayBuffer) {
  const { cols, dir, count, offsets, coarse } = skyDirectory(buffer);
  const sizes = new Uint32Array(Math.ceil(cols / columnsPerStrip));
  const strip = new Uint16Array(count).fill(0xffff);
  const position = new Uint32Array(count);
  if (offsets.getUint32(0, true) !== 0) throw Error('Invalid first sky offset');
  for (let cell = 0; cell < dir.length; cell++) {
    const record = dir[cell] - 2;
    if (record < 0) continue;
    if (record >= count || strip[record] !== 0xffff) throw Error('Invalid sky record');
    strip[record] = Math.floor((cell % cols) / columnsPerStrip);
  }
  const offset = (record: number) => offsets.getUint32(4 * record, true);
  for (let record = 0; record < count; record++) {
    const id = strip[record], length = offset(record + 1) - offset(record);
    if (id >= sizes.length || length <= 0) throw Error('Missing sky record');
    position[record] = sizes[id];
    sizes[id] += length;
  }
  return { strip, position, offset, sizes, directory: new Uint8Array(buffer, 0, coarse.byteOffset) };
}

async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return btoa(String.fromCharCode(...new Uint8Array(hash)));
}

export async function loadSkyDirectory(index: SkyStripIndex | undefined,
  read: (url: string) => Promise<ArrayBuffer>, original: () => Promise<ArrayBuffer>) {
  if (index?.counts && globalThis.crypto?.subtle) {
    try {
      const [url, size, digest] = index.counts;
      const buffer = expandSkyCounts(await read(url), size);
      if (await sha256(new Uint8Array(buffer)) === digest) return buffer;
    } catch { /* The complete original also works without compact assets. */ }
  }
  return original();
}

/** Nothing is fetched or indexed until a mixed chunk is visible at detail
 * zoom. The sky worker serves all seeds for one capture mode. */
export function skyStripReader(buffer: ArrayBuffer, index: SkyStripIndex | undefined,
  load: (url: string) => Promise<ArrayBuffer>) {
  if (!index || !globalThis.crypto?.subtle) return;
  const pending = new Map<number, Promise<Uint8Array<ArrayBuffer>>>();
  const prepare = async () => {
    const layout = skyStripLayout(buffer);
    if (layout.sizes.length !== index.strips.length || await sha256(layout.directory) !== index.directory)
      throw Error('Mismatched sky directory');
    return layout;
  };
  let prepared: ReturnType<typeof prepare> | undefined;
  return async (record: number) => {
    const { strip, position, offset, sizes } = await (prepared ??= prepare());
    const id = strip[record], file = index.strips[id];
    if (!file) throw Error('Missing sky strip');
    let data = pending.get(id);
    if (!data) {
      data = load(file[0]).then(async body => {
        const bytes = new Uint8Array(body);
        if (bytes.length !== sizes[id] || await sha256(bytes) !== file[1])
          throw Error('Invalid sky strip');
        return bytes;
      });
      pending.set(id, data);
    }
    const start = position[record];
    return (await data).subarray(start, start + offset(record + 1) - offset(record));
  };
}
