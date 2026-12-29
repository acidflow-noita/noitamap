import type { MaskBounds } from '../mask-index';

// Keep the first two 512-wide RGBA16UI rows intact. Six index rows cover
// 48 aligned 256px blocks. Only changed 16x16 pages have pixel storage.
// This layout uses the existing material sampler, including on 16-unit GPUs.
const ROW = 512 * 4, HEADER = 6, PAGE = 16, CAP = 2048;
export const PREVIEW_ROWS = 2 + HEADER + CAP * PAGE * PAGE / ROW;

export function previewPages(bounds: MaskBounds, edits: Uint32Array) {
  const { width, height } = bounds;
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n % PAGE === 0) ||
      width * height > HEADER * ROW * PAGE * PAGE) return;
  const table = new Uint16Array(HEADER * ROW);
  let count = 0;
  for (const word of edits) {
    const pixel = word & 0x3fffff, code = word >>> 22;
    if (pixel >= width * height || !code || code > 512) return;
    const page = (Math.floor(pixel / width) >> 4) * (width >> 4) + ((pixel % width) >> 4);
    if (!table[page]) {
      if (count === CAP) return;
      table[page] = ++count;
    }
  }
  const data = new Uint16Array((HEADER + Math.ceil(count / 8)) * ROW);
  data.set(table);
  for (const word of edits) {
    const pixel = word & 0x3fffff, x = pixel % width, y = Math.floor(pixel / width);
    const page = table[(y >> 4) * (width >> 4) + (x >> 4)];
    data[HEADER * ROW + (page - 1) * 256 + (y & 15) * 16 + (x & 15)] = word >>> 22;
  }
  return data;
}

/** Override display materials immediately before texture selection. The
 * material ID path exits earlier and always returns the original grid. */
export function previewShader(fragment: string) {
  const anchor = fragment.includes('if (mat == 0) return;')
    ? 'if (mat == 0) return;' : 'if (mat >= 0) {\nif (mat > 0) engMaterialColor(mat, w);';
  if (fragment.split(anchor).length !== 2 || !fragment.includes('out vec4 outColor;'))
    throw new Error('Unsupported terrain preview shader');
  return fragment.replace('out vec4 outColor;', 'out vec4 outColor;\nuniform ivec4 u_previewBounds;')
    .replace(anchor, `ivec2 localCell = w - u_previewBounds.xy;
if (u_invZoom <= 2.0 && all(lessThan(uvec2(localCell), uvec2(u_previewBounds.zw)))) {
    int key = (localCell.y >> 4) * (u_previewBounds.z >> 4) + (localCell.x >> 4);
    uvec4 row = texelFetch(u_matMetaTex, ivec2((key >> 2) & 511, 2 + (key >> 11)), 0);
    int page = int(row[key & 3]);
    if (page != 0) {
        int offset = (page - 1) * 256 + (localCell.y & 15) * 16 + (localCell.x & 15);
        uvec4 codes = texelFetch(u_matMetaTex, ivec2((offset >> 2) & 511, 8 + (offset >> 11)), 0);
        int code = int(codes[offset & 3]);
        if (code > 0) mat = code - 1;
    }
}
${anchor}`);
}
