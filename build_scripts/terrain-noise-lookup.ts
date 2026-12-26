import { resolve } from 'node:path';

/** Keep both prewarming and rendering on exactly the same sampler layout. */
export function precomputeNoiseLookups(source: string): string {
  function change(before: string, after: string, count = 1) {
    if (source.split(before).length !== count + 1) throw Error('Review changed terrain noise rule: ' + before);
    source = source.replaceAll(before, after);
  }

  // Coordinates are wrapped at the boundary where the original tables repeat.
  change('int noiseAt(int i) { return int(texelFetch(u_noiseTex, ivec2(i, 0), 0).r); }',
    'vec2 edgeGradient(ivec2 p) { return vec2(texelFetch(u_noiseTex, p & 255, 0).rg) - vec2(1.0); }');
  change('int m12 = int(uint(noiseAt(noiseAt(i1) + i2)) % 12u);',
    'vec2 edge = edgeGradient(ivec2(i2, i1));');
  change('int m12 = int(uint(noiseAt(noiseAt(s2 + i1) + i2 + s1)) % 12u);',
    'vec2 edge = edgeGradient(ivec2(i2 + s1, i1 + s2));');
  change('int m12 = int(uint(noiseAt(noiseAt(i1 + 1) + i2 + 1)) % 12u);',
    'vec2 edge = edgeGradient(ivec2(i2 + 1, i1 + 1));');
  change('int permC(int i) { return int(texelFetch(u_noiseTex, ivec2(i, 1), 0).r); }',
    `vec2 classicGradient(ivec2 p) {
return vec2(texelFetch(u_noiseTex, (p & 255) + ivec2(0, 256), 0).rg) - vec2(2.0);
}`);
  change('float csCorner(float cx, float cy, int g)', 'float csCorner(float cx, float cy, vec2 g)');
  change(`float u = (g & 7) < 4 ? cx : cy;
float v = (g & 7) < 4 ? cy : cx;
if ((g & 1) != 0) u = -u;
v = v * (((g & 2) != 0) ? -2.0 : 2.0);
return (u + v) * (t2 * t2);`, 'return (cx * g.x + cy * g.y) * (t2 * t2);');
  change('permC(permC(jj) + ii)', 'classicGradient(ivec2(ii, jj))');
  change('permC(permC(jj + j1) + ii + i1)', 'classicGradient(ivec2(ii + i1, jj + j1))');
  change('permC(permC(jj + 1) + ii + 1)', 'classicGradient(ivec2(ii + 1, jj + 1))');

  change('int permP(int i) { return int(texelFetch(u_noiseTex, ivec2(i, 2), 0).r); }',
    'int customPermutation(int x, int y) { return int(texelFetch(u_noiseTex, ivec2(x, y), 0).a); }');
  change('int pX = permP(X), pX1 = permP(Xp);', '', 2);
  for (const y of ['Y', 'Yp']) {
    change('permP(pX + ' + y + ')', 'customPermutation(X, ' + y + ')', 2);
    change('permP(pX1 + ' + y + ')', 'customPermutation(Xp, ' + y + ')', 2);
  }
  if (/\b(?:m12|noiseAt|permC|permP)\b/.test(source)) throw Error('Review remaining permutation lookups');
  return source;
}

export function precomputeNoiseTexture(source: string) {
  const helper = resolve(import.meta.dirname, '../src/telescope/terrain-noise.ts');
  const header = `import { terrainNoiseTexels } from ${JSON.stringify(helper)};
import { EDGE_SIGNS } from '../edge_noise.js';
`;
  source = source.replace(/\r\n/g, '\n');
  const upload = `gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8UI, table.width, table.height, 0,
        gl.RED_INTEGER, gl.UNSIGNED_BYTE, table.data);`;
  // createPermTexture has an identical upload but still needs the original layout.
  const body = source.match(/export function createNoiseTexture\(gl, table\) \{[^}]*\}/)?.[0];
  if (!body || body.split(upload).length !== 2) throw Error('Review changed terrain noise texture');
  return header + source.replace(body, body.replace(upload, `gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, 256, 512, 0,
        gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, terrainNoiseTexels(table, EDGE_SIGNS));`));
}
