// WebGL2 only guarantees 2048 texels per side. The large terrain planes
// contain one scalar per cell. Put four consecutive cells into each RGBA
// texel so the material ID, palette index and coverage stay bit-exact.
const SIDE = 2048, ROW = SIDE * 4;
type Cells = Uint8Array | Uint16Array | Float32Array;

export function uploadPackedCells(gl: WebGL2RenderingContext, data: Cells, width: number, height: number) {
  if (!(data instanceof Uint8Array || data instanceof Uint16Array || data instanceof Float32Array) ||
      !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width * height !== data.length || data.length > ROW * SIDE)
    throw new RangeError('Invalid packed terrain plane');
  const floating = data instanceof Float32Array;
  const format = floating ? gl.RGBA : gl.RGBA_INTEGER;
  const internal = floating ? gl.RGBA32F : data instanceof Uint8Array ? gl.RGBA8UI : gl.RGBA16UI;
  const type = floating ? gl.FLOAT : data instanceof Uint8Array ? gl.UNSIGNED_BYTE : gl.UNSIGNED_SHORT;
  const target = gl.TEXTURE_2D, texture = gl.createTexture();
  if (!texture) throw new Error('Packed terrain allocation failed');
  try {
    gl.bindTexture(target, texture);
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const rows = Math.floor(data.length / ROW), remainder = data.length % ROW;
    if (!remainder) {
      gl.texImage2D(target, 0, internal, SIDE, rows, 0, format, type, data);
    } else {
      // Keep the original grid. Padding only the last row avoids a second
      // full-size allocation, especially for floating-point coverage.
      gl.texImage2D(target, 0, internal, SIDE, rows + 1, 0, format, type, null);
      if (rows) gl.texSubImage2D(target, 0, 0, 0, SIDE, rows, format, type, data);
      const tail = floating ? new Float32Array(ROW) : data instanceof Uint8Array ? new Uint8Array(ROW) : new Uint16Array(ROW);
      tail.set(data.subarray(rows * ROW));
      gl.texSubImage2D(target, 0, 0, rows, SIDE, 1, format, type, tail);
    }
    return texture;
  } catch (error) {
    gl.deleteTexture(texture);
    throw error;
  }
}

// Keep the real widths for wrapped lattice coordinates and stripe indices.
// The small pair dictionary uses its original scalar layout.
const packedReads = `
uniform highp ivec3 u_packedSize;
ivec2 packedCell(int i) { return ivec2((i >> 2) & 2047, i >> 13); }
uint atlasCell(ivec2 p) {
    int i = p.y * u_packedSize.z + p.x;
    return texelFetch(u_atlasTex, packedCell(i), 0)[i & 3];
}
uint materialCell(ivec2 p) {
    int i = p.y * u_packedSize.x + p.x;
    return texelFetch(u_latMatTex, packedCell(i), 0)[i & 3];
}
float coverageCell(ivec2 p) {
    int i = p.y * u_packedSize.x + p.x;
    return texelFetch(u_covTex, packedCell(i), 0)[i & 3];
}
`;

export function packedTerrainShader(source: string) {
  for (const [read, packed] of [
    ['texelFetch(u_atlasTex, ivec2(m0.x + lx, m0.y + ly), 0).r', 'atlasCell(ivec2(m0.x + lx, m0.y + ly))'],
    ['textureSize(u_latMatTex, 0)', 'u_packedSize.xy'],
    ['texelFetch(u_latMatTex, p, 0).r', 'materialCell(p)'],
    ['texelFetch(u_covTex, p, 0).r', 'coverageCell(p)'],
    ['int pairRow(', packedReads + 'int pairRow('],
  ]) {
    if (!source.includes(read)) throw new Error('Packed terrain shader input changed');
    source = source.replaceAll(read, packed);
  }
  return source;
}
