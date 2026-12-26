import UPNG from 'upng-js';

// The largest shipped image has 6,123,520 pixels, 89 chunks and fits in
// one archive page. Check the envelope before either decoder allocates.
const maxBytes = 2 * 1024 * 1024;
const maxPixels = 8 * 1024 * 1024;
const crcTable = new Uint32Array(256);
for (let i = 0; i < crcTable.length; i++) {
  let crc = i;
  for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  crcTable[i] = crc;
}

/** The source is a verified game archive entry. Keep tRNS and the authored
 * palette, but omit color profiles, text and animation extensions. Compact
 * the private Blob copy in place so there is no second buffer per chunk. */
async function read(source: Blob) {
  if (source.size < 57 || source.size > maxBytes) throw Error('Invalid game PNG size');
  const bytes = new Uint8Array(await source.arrayBuffer());
  const view = new DataView(bytes.buffer);
  if (bytes.length !== source.size || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a)
    throw Error('Invalid game PNG signature');
  let at = 8, write = 8, width = 0, height = 0, type = 0, depth = 0;
  let palette = 0, alpha = false, payload = 0, ended = false;
  for (let count = 0; count < 512 && at + 12 <= bytes.length; count++) {
    const size = view.getUint32(at), end = at + 12 + size;
    if (end > bytes.length) throw Error('Truncated game PNG chunk');
    const tag = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(tag) || (!count && tag !== 'IHDR'))
      throw Error('Invalid game PNG chunk');
    let crc = 0xffffffff;
    for (let i = at + 4; i < end - 4; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
    if ((~crc >>> 0) !== view.getUint32(end - 4)) throw Error('Corrupt game PNG chunk');
    let keep = true;
    if (tag !== 'IDAT' && payload) ended = true;
    switch (tag) {
      case 'IHDR': {
        if (count || size !== 13) throw Error('Invalid game PNG header');
        width = view.getUint32(at + 8);
        height = view.getUint32(at + 12);
        depth = bytes[at + 16];
        type = bytes[at + 17];
        if (!width || !height || width > 8192 || height > 8192 || width * height > maxPixels ||
            ![0, 2, 3, 4, 6].includes(type) || ![1, 2, 4, 8, 16].includes(depth) ||
            (depth < 8 && type !== 0 && type !== 3) || (depth === 16 && type === 3) ||
            bytes[at + 18] || bytes[at + 19] || bytes[at + 20] > 1)
          throw Error('Invalid game PNG dimensions or format');
        break;
      }
      case 'PLTE':
        if (palette || alpha || payload || !size || size % 3 || size > 768 || type === 0 || type === 4 ||
            (type === 3 && size / 3 > 1 << depth)) throw Error('Invalid game PNG palette');
        palette = size / 3;
        break;
      case 'tRNS':
        if (alpha || payload || !(type === 0 && size === 2 || type === 2 && size === 6 ||
            type === 3 && size > 0 && size <= palette)) throw Error('Invalid game PNG color key');
        alpha = true;
        break;
      case 'IDAT':
        if (ended || (type === 3 && !palette)) throw Error('Invalid game PNG data');
        payload += size;
        break;
      case 'IEND':
        if (size || !payload || end !== bytes.length) throw Error('Invalid game PNG end');
        break;
      default:
        if (!(bytes[at + 4] & 32)) throw Error('Unknown critical game PNG chunk');
        keep = false;
    }
    if (keep) {
      if (write !== at) bytes.copyWithin(write, at, end);
      write += end - at;
    }
    if (tag === 'IEND') return { bytes: bytes.subarray(0, write), width, height };
    at = end;
  }
  throw Error('Incomplete game PNG');
}

export async function sanitize(source: Blob) {
  return new Blob([(await read(source)).bytes], { type: 'image/png' });
}

export async function decode(source: Blob, wantBitmap: boolean) {
  const { bytes, width, height } = await read(source);
  const image = UPNG.decode(bytes);
  if (image.width !== width || image.height !== height) throw Error('Unexpected game PNG dimensions');
  const data = new Uint8Array(UPNG.toRGBA8(image)[0]);
  if (data.byteLength !== width * height * 4) throw Error('Unexpected game PNG output');
  const bitmap = wantBitmap && typeof createImageBitmap === 'function'
    ? await createImageBitmap(new Blob([bytes], { type: 'image/png' })) : null;
  return { data, width, height, bitmap };
}
