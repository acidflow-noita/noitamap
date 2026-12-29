import { TRANSPARENT_MATTE_COLOR } from '../../portals/suns/runtime/alpha.mjs';
import type { MaskBounds } from '../mask-index';
import { DEFAULT_LIGHTING, LIGHTING_CONSTANTS, NOITA_LIGHTING_GLSL } from '../../portals/suns/runtime/noita-lighting.mjs';

// Keep the first two 512-wide RGBA16UI rows intact. Six index rows cover
// 48 aligned 256px blocks. Only changed 16x16 pages have pixel storage.
// This layout uses the existing material sampler, including on 16-unit GPUs.
const ROW = 512 * 4, HEADER = 6, PAGE = 16, CAP = 2048, LIT = 0x8000;
export const PREVIEW_ROWS = 2 + HEADER + CAP * PAGE * PAGE / ROW;

export function previewPages(bounds: MaskBounds, edits: Uint32Array, glow?: Uint32Array): Uint16Array<ArrayBuffer> | undefined {
  const { width, height } = bounds;
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0 && n % PAGE === 0) ||
      width * height > HEADER * ROW * PAGE * PAGE) return;
  const table = new Uint16Array(HEADER * ROW);
  const key = (pixel: number) => (Math.floor(pixel / width) >> 4) * (width >> 4) + ((pixel % width) >> 4);
  for (const word of edits) {
    const pixel = word & 0x3fffff, code = word >>> 22;
    if (pixel >= width * height || !code || code > 512) return;
    table[key(pixel)] = 1;
  }
  // The first plane always stores the exact material codes, including zero
  // for an unchanged lit pixel. Two more planes carry RGB8 on lit pages only.
  if (glow) for (let i = 0; i < glow.length; i += 2) {
    if (glow[i] >= width * height || i + 1 >= glow.length || glow[i + 1] > 0xffffff) return;
    table[key(glow[i])] = LIT;
  }
  let count = 0;
  for (let i = 0; i < width * height / 256; i++) {
    if (!table[i]) continue;
    const lit = table[i] & LIT;
    table[i] = (count + 1) | lit;
    count += lit ? 3 : 1;
    // Drop only the optional lighting if it would crowd out the edits.
    if (count > CAP) return glow ? previewPages(bounds, edits) : undefined;
  }
  const data = new Uint16Array((HEADER + Math.ceil(count / 8)) * ROW);
  data.set(table);
  function offset(pixel: number) {
    const x = pixel % width, y = Math.floor(pixel / width);
    const page = table[(y >> 4) * (width >> 4) + (x >> 4)] & ~LIT;
    return HEADER * ROW + (page - 1) * 256 + (y & 15) * 16 + (x & 15);
  }
  for (const word of edits) data[offset(word & 0x3fffff)] = word >>> 22;
  if (glow) for (let i = 0; i < glow.length; i += 2) {
    const at = offset(glow[i]), rgb = glow[i + 1];
    data[at + 256] = rgb >> 8;
    data[at + 512] = rgb & 255;
  }
  return data;
}

// The map has its own background. Choose direct light so zero emission
// preserves the original map colors, then keep the output premultiplied.
const { ambient } = DEFAULT_LIGHTING;
const { gamma, directPower, directScale, glowCutoff } = LIGHTING_CONSTANTS;
const exposure = (1 - ambient) ** (gamma / directPower) / directScale;
const matte = [16, 8, 0].map(shift => (TRANSPARENT_MATTE_COLOR >> shift) & 255).join(', ');
const lighting = `
${NOITA_LIGHTING_GLSL}
vec3 previewGlow = vec3(0.);
void lightPreview() {
    if (!any(greaterThan(previewGlow, vec3(0.)))) return;
    // Use the same transparent reference surface as unmatteRGBA. The
    // background remains visible behind air and translucent pool edges.
    vec3 bg = vec3(${matte}) / 255.;
    vec3 rgb = noitaComposite(outColor, previewGlow, bg, true, vec3(${exposure}),
                               vec3(0.), ${ambient}, vec3(1.));
    vec3 coverage = max((rgb - bg) / (1. - bg), (bg - rgb) / bg);
    float a = max(outColor.a, max(coverage.r, max(coverage.g, coverage.b)));
    outColor = vec4(rgb - bg * (1. - a), a);
}
uint previewWord(int offset) {
    uvec4 row = texelFetch(u_matMetaTex, ivec2((offset >> 2) & 511, 8 + (offset >> 11)), 0);
    return row[offset & 3];
}
`;

/** Override display materials immediately before texture selection. The
 * material ID path exits earlier and always returns the original grid. */
export function previewShader(fragment: string) {
  const direct = fragment.includes('if (mat == 0) return;');
  const anchor = direct ? 'if (mat == 0) return;' : 'if (mat >= 0) {\nif (mat > 0) engMaterialColor(mat, w);';
  const tail = 'if (entry != 0u) materialTexel(int(entry), w, outColor);';
  if (fragment.split(anchor).length !== 2 || !fragment.includes('out vec4 outColor;') ||
      (direct && fragment.split(tail).length !== 2)) throw new Error('Unsupported terrain preview shader');
  // The shared filter handles both branches in a single call site. The
  // original shader finishes engine color in the material branch instead.
  if (direct) fragment = fragment.replace(tail, tail + '\nlightPreview();');
  return fragment.replace('out vec4 outColor;', 'out vec4 outColor;\nuniform ivec4 u_previewBounds;\n' + lighting)
    .replace(anchor, `ivec2 localCell = w - u_previewBounds.xy;
if (u_invZoom <= 2.0 && all(lessThan(uvec2(localCell), uvec2(u_previewBounds.zw)))) {
    int key = (localCell.y >> 4) * (u_previewBounds.z >> 4) + (localCell.x >> 4);
    uvec4 row = texelFetch(u_matMetaTex, ivec2((key >> 2) & 511, 2 + (key >> 11)), 0);
    int page = int(row[key & 3]);
    if (page != 0) {
        int offset = ((page & 32767) - 1) * 256 + (localCell.y & 15) * 16 + (localCell.x & 15);
        int code = int(previewWord(offset));
        if (code > 0) mat = code - 1;
        if ((page & 32768) != 0) {
            uint rg = previewWord(offset + 256);
            vec3 bytes = vec3(rg >> 8u, rg & 255u, previewWord(offset + 512));
            previewGlow = max(vec3(0.), bytes / 255. - ${glowCutoff});
        }
    }
}
${direct ? 'if (mat == 0) { lightPreview(); return; }' : anchor + '\nlightPreview();'}`);
}
