import { PLANE_STRIDE } from '../worldgen/biome-layout';

// Extract the exact retry sample domain. The same linked fragment program
// resolves both initial and retry cells, including biome wobble and band order.
function once(text: string, a: string, b: string) {
  if (text.split(a).length !== 2) throw Error('Review generated code near '+a);
  return text.replace(a, b);
}
function part(text: string, a: string, b: string) {
  const x=text.indexOf(a), y=text.indexOf(b,x+a.length);
  if(x<0||y<=x)throw Error('Review generated section '+a);
  return text.slice(x,y);
}
export function retryVertex(vertex: string) {
  const body=vertex.slice(vertex.indexOf('void main() {')+'void main() {'.length,vertex.lastIndexOf('}'));
  return `#version 300 es
precision highp float;
precision highp int;
layout(location=0) in vec4 a_retryRect;
layout(location=1) in vec3 a_retrySource;
uniform bool u_retryBake;
uniform vec2 u_retrySize;
flat out highp ivec3 v_retry;
void main() {
  v_retry = ivec3(0);
  if (u_retryBake) {
    vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1);
    vec2 target = a_retryRect.xy + q * a_retryRect.zw;
    gl_Position = vec4(target / u_retrySize * 2.0 - 1.0, 0.0, 1.0);
    v_retry = ivec3(a_retrySource);
    return;
  }
  ${body}
}`;
}

export function singleEvaluation(input: string, chromium = false) {
  let s=input;
  {
    // Stack the two original RGBA8UI chunk arrays. Keep every original
    // texel and release exactly one sampler for the retry atlas.
    s=once(s,'uniform highp usampler2D u_fgTex;', '');
    s=once(s,'texelFetch(u_fgTex, ivec2(pmod(p.x, u_mapWidth), clamp(p.y, 0, u_maxRow)), 0)',
      'texelFetch(u_chunkTex, ivec2(pmod(p.x, u_mapWidth), clamp(p.y, 0, u_maxRow) + 48), 0)');
  }
  s=once(s,'out vec4 outColor;',`out vec4 outColor;
uniform highp sampler2D u_retryTex;
uniform bool u_retryBake;
uniform int u_retryLiquidStart;
flat in highp ivec3 v_retry;
int retryIndex;`);
  s=once(s,`if (y >= min(s.z, sourceY) - reach && y < bottom)
return ivec3(s.z + u_verticalPlane * ${PLANE_STRIDE}, s.w, bottom + u_verticalPlane * ${PLANE_STRIDE});`,
  `if (y >= min(s.z, sourceY) - reach && y < bottom) {
retryIndex = (record - u_mapWidth * 48) >> 1;
return ivec3(s.z + u_verticalPlane * ${PLANE_STRIDE}, s.w, bottom + u_verticalPlane * ${PLANE_STRIDE});
}`);
  s=once(s, 'void main() {', `int retryWorld(int x) {
return fdiv(x + u_centerPx, u_worldWidth) + 2;
}
bool retryLiquid(ivec2 w) {
int block = (retryIndex * 3 + (u_verticalPlane + 1)) * 5 + retryWorld(w.x);
ivec2 at = ivec2(((block & 7) << 9) + (w.x & 511), u_retryLiquidStart + (block >> 3));
return texelFetch(u_retryTex, at, 0).r > 0.5;
}
bool retryGrass(ivec2 w) {
int column = pmod((w.x + u_centerPx) >> 9, u_mapWidth);
int row = clamp((w.y + u_baseY) >> 9, 0, u_maxRow);
int tile = int(texelFetch(u_retryTex, ivec2(row * u_mapWidth + column, 0), 0).r * 255.0 + 0.5);
int block = tile * 5 + retryWorld(w.x);
ivec2 at = ivec2((block & 7) << 9, 2 + ((block >> 3) << 9)) + (w & 511);
float center = texelFetch(u_retryTex, at, 0).r;
return center > 0.875 || (center > 0.5 && texelFetch(u_retryTex, at - ivec2(1, 0), 0).r > 0.125 &&
texelFetch(u_retryTex, at + ivec2(1, 0), 0).r > 0.125);
}
void main() {`);
  s=once(s, 'g_sub = off - floor(off);', `g_sub = off - floor(off);
if (u_retryBake) w = ivec2(gl_FragCoord.xy) + v_retry.xy;`);
  const body=part(s,'ivec2 originalW = w;', 'uint physicalInfo;');
  s=once(s,body,`int plantRow = 0;
ivec3 liquid = ivec3(0);

int mat = -1;
bool mine = false;
`);
  s=once(s,'if (pass == 0) {','if (!u_retryBake) {');
  const retries=part(s,'if (grassProbe != 0) {','if (mat == 0 && u_verticalPlane == 0 && u_liquidRow > 0) {');
  s=once(s,retries,`if (u_retryBake) {
// Only exact material equality is needed by a liquid. Grass can
// distinguish soil, sand, other occupied cells, and a vacant cell.
float code = v_retry.z > 0 ? (mat == v_retry.z ? 1.0 : 0.0) :
             mat == 116 ? 1.0 : mat == 5 ? 0.66666667 : mat > 0 ? 0.33333333 : 0.0;
outColor = vec4(code, 0.0, 0.0, 1.0);
return;
}
liquid = nmLiquidSurface(w, plantRow);
if (mat != 0) {
if (mat == liquid.y && w.y < liquid.x) mat = 0;
} else if (liquid.y != 0 && w.y >= liquid.x && nmLiquidOwned(ivec2(w.x, liquid.z)) && retryLiquid(w)) {
mat = liquid.y;
} else if (mine && (w.x & 511) != 0 && (w.x & 511) != 511 && (w.y & 511) != 511 && retryGrass(w)) {
mat = 158;
}
`);
  if(!s.includes(part(input,'uint mode = (info >> 8)','if (grassProbe != 0) {')) ||
     !s.includes(part(input,'float magicNoise(','ivec3 nmLiquidSurface(')) ||
     !s.includes(input.slice(input.indexOf('if (mat == 0 && u_verticalPlane == 0 && u_liquidRow > 0) {'))) ||
     s.includes('grassProbe') || s.includes('pass < 5'))throw Error('Review changed procedural body');
  // Keep float32 products at the boundaries used by the original loop.
  // The rare material hashes lose substantial precision if a multiply is
  // fused with the subtraction of its integer part. In the warp and cave
  // samplers, preserve the original grouping before rescaling the grid.
  s = roundCarveInput(s);
  s = once(s, "base * PK_SCALAR", "qaRound(base * PK_SCALAR)");
  s = once(s, "base * PK_V0", "qaRound(base * PK_V0)");
  s = once(s, "base * PK_V1", "qaRound(base * PK_V1)");
  s = once(s, "base * PK_V2", "qaRound(base * PK_V2)");
  s = once(s, "X * ENG_WARP_CX", "qaRound(X * ENG_WARP_CX)");
  s = once(s, "Y * ENG_WARP_CY", "qaRound(Y * ENG_WARP_CY)");
  s = once(s, "X * ENG_F2", "qaRound(X * ENG_F2)");
  s = once(s, "Y * ENG_F2", "qaRound(Y * ENG_F2)");
  s = once(s, "pv * fyM", "qaRound(pv * fyM)");
  s = once(s, "vn * ax", "qaRound(vn * ax)");
  s = once(s, "n1 * 15.5", "qaRound(n1 * 15.5)");
  s = once(s, "float(w.x) * 0.035", "qaRound(float(w.x) * 0.035)");
  s = once(s, "float(w.y) * 0.07", "qaRound(float(w.y) * 0.07)");
  s = once(s, "(float(w.y) + warp) * 0.048927501", "qaRound((float(w.y) + warp) * 0.048927501)");
  s = once(s, "(float(w.x) + warp) * 0.048927501", "qaRound((float(w.x) + warp) * 0.048927501)");
  s = once(s, "fx * t1.z", "qaRound(fx * t1.z)");
  s = once(s, "fy * t1.w", "qaRound(fy * t1.w)");
  s = once(s, "(wx * 0.49162514 + 2560.0) * 0.1", "qaRound((wx * 0.49162514 + 2560.0) * 0.1)");
  s = once(s, "(wx * 0.49162514 + modOff) * 0.1", "qaRound((wx * 0.49162514 + modOff) * 0.1)");
  s = once(s, "(2560.0 * 6.86035959282328e-7 + wy * 0.49162514) * 0.1", "qaRound((2560.0 * 6.86035959282328e-7 + wy * 0.49162514) * 0.1)");
  s = once(s, "(modOff * 6.86035959282328e-7 + wy * 0.49162514) * 0.1", "qaRound((modOff * 6.86035959282328e-7 + wy * 0.49162514) * 0.1)");
  s = once(s, "a * ((wx * 0.5) * 0.02)", "qaRound(a * ((wx * 0.5) * 0.02))");
  s = once(s, "((wy * 0.5) * 0.02) * a", "qaRound(((wy * 0.5) * 0.02) * a)");
  s = once(s, "(wx * 0.5) * 0.02", "qaRound((wx * 0.5) * 0.02)");
  s = once(s, "(wy * 0.5) * 0.02", "qaRound((wy * 0.5) * 0.02)");
  s = once(s, "wx * 0.05243442 * t3p.x + 0.1", "qaRound(wx * 0.05243442 * t3p.x + 0.1)");
  s = once(s, "wy * 0.05243442 * t3p.y + 0.1", "qaRound(wy * 0.05243442 * t3p.y + 0.1)");
  s = once(s, "wx * 0.05243442", "qaRound(wx * 0.05243442)");
  s = once(s, "wy * 0.05243442", "qaRound(wy * 0.05243442)");
  s = once(s, "a = a + 10.0; a = a * t; a = a * t; a = a * t;", "a = a + 10.0; a = qaRound(a * t); a = a * t; a = a * t;");
  // Match Windows Chromium's original octave rotation, cave interpolation
  // and material blend. The middle corner rounds before the other two
  // contributions are accumulated. These boundaries affect material IDs.
  if (chromium) {
    for (const product of [
      "M1 * y", "-M0 * y", "(t2p.y * matWeight) * mn",
      "csCorner(x1, y1, classicGradient(ivec2(ii + i1, jj + j1)))",
      "((n1 + n0) + n2) * 40.0",
    ]) s = once(s, product, "qaRound(" + product + ")");
    // Keep the four successive multiplies in source order. Replacing
    // them with two squarings shifts some densities across -0.25.
    for (const [dot, weight] of [
      ["(edge.y * d9 + edge.x * d10)", "d5"],
      ["(edge.y * e3 + edge.x * e7)", "d5b"],
      ["(edge.y * e4 + edge.x * e11)", "d3"],
    ]) {
      const factor = " * " + weight;
      let product = dot;
      for (let i = 0; i < 3; i++) product = "qaRound(" + product + factor + ")";
      product += factor;
      s = once(s, dot + factor.repeat(4), weight === "d5b" ? "qaRound(" + product + ")" : product);
    }
  }
  return shareMaterialFilter(useEdgeMasks(s));
}

// ANGLE inlines the entire zoom filter at each call site. Both the
// engine and the overlay can instead return one atlas entry. Zero means
// the branch has already supplied its flat colour (or transparent air).
function shareMaterialFilter(s: string) {
  s = once(s, 'void engMaterialColor(int mat, ivec2 w) {', 'uint engMaterialEntry(int mat) {');
  s = once(s, 'if (u_matDetail && entry > 0u) { materialTexel(int(entry), w, outColor); return; }',
    'if (u_matDetail && entry > 0u) return entry;');
  const flat = 'outColor = vec4(vec3(mc.yzw) / 255.0 * a, a);';
  s = once(s, flat, flat + '\nreturn 0u;');
  s = once(s, 'int mat = -1;\nbool mine', 'bool mine');
  s = once(s, 'if (u_engineTerrain) {', 'int mat = -1;\nif (u_engineTerrain) {');
  return once(s, `if (mat >= 0) {
if (mat > 0) engMaterialColor(mat, w);
return;
}
}
uint entry = resolveOverlay(w, wFold);`, `if (mat == 0) return;
}
uint entry;
if (mat > 0) entry = engMaterialEntry(mat);
else entry = resolveOverlay(w, wFold);`);
}

// The physical pixel coordinates are converted to the cave grid before
// subtracting the integer part. After removal of the retry loop ANGLE
// can fold each multiply into the fractional subtraction. Preserve the
// reference float32 product at this boundary, including negative cells.
// u_retryLiquidStart is a nonnegative texture row, so its unsigned high
// bit is always zero. The bitwise operation keeps all 32 original bits.
export function roundCarveInput(source: string) {
  const declaration='float magicNoise(float x, float y) {';
  const x='wx * (smoothMode ? 0.02 : 0.025)';
  const y='wy * (smoothMode ? 0.021 : 0.025)';
  const call='engCarveVN('+x+', '+y+', smoothMode)';
  if(source.split(declaration).length!==2 || source.split(call).length!==2)
    throw Error('Review changed cave sampling');
  return source.replace(declaration,
    'float qaRound(float v) { return uintBitsToFloat(floatBitsToUint(v) ^ (uint(u_retryLiquidStart) >> 31)); }\n'+declaration)
    .replace(call,'engCarveVN(qaRound('+x+'), qaRound('+y+'), smoothMode)');
}

// The original shader checks the same ordered neighbours for every pixel
// near a chunk boundary. Use the uploaded masks for those comparisons.
// Keep the distinct truncation (engine) and floor (overlay) rules when
// both paths use the same continuous noise displacement.
function useEdgeMasks(s: string) {
  if (!s.includes('const int CHUNK = 512;') || !s.includes('const int BAND = 42;'))
    throw Error('Unsupported terrain edge geometry');
  const cut = (a: string, b: string, replacement: string) => {
    s = once(s, part(s, a, b), replacement);
  };
  cut('int wobbledParity(', 'int rasterChunk(', '');
  cut('void biomeAt(', 'vec2 classicGradient(', `ivec2 edgeDir, edgeChunk, edgeOrigin;
uint edgeMask;
uvec4 edgeRules;
vec2 warpedWorld;
void prepareEdges(ivec2 w) {
ivec2 s = w + ivec2(u_centerPx, u_baseY);
ivec2 sub = s & 511;
edgeChunk = s >> 9;
edgeOrigin = ivec2(pmod(edgeChunk.x, u_mapWidth), clamp(edgeChunk.y, 0, u_maxRow));
edgeDir = ivec2(greaterThan(sub, ivec2(470))) - ivec2(lessThan(sub, ivec2(42)));
int bit = edgeDir.x + 3 * edgeDir.y + 4;
edgeMask = 0u;
if (bit == 4) return;
edgeMask = 1u << (bit - int(bit > 4));
int row = clamp(edgeChunk.y - u_verticalPlane * 48, -1, 48);
edgeRules = texelFetch(u_chunkTex, ivec2(edgeOrigin.x, 97 + row), 0);
if (((edgeRules.x | edgeRules.y) & edgeMask) == 0u) return;
float k = magicNoise(float(s.x) * 0.05, float(s.y) * 0.05);
float offCol = sin(float(s.y) * 0.005) * 30.0 + k * 11.0;
float offRow = cos(float(s.x) * 0.005) * 30.0 + k * 11.0;
warpedWorld = vec2(offCol + float(s.x), offRow + float(s.y));
}
void overlayBiome(int wx, int wy, out ivec2 pos, out bool ignored) {
pos = edgeOrigin;
ignored = false;
if (!u_edgeNoise || edgeMask == 0u) return;
if ((edgeRules.z & edgeMask) != 0u) {
ignored = true;
return;
}
if ((edgeRules.y & edgeMask) == 0u) return;
ivec2 changed = ((ivec2(floor(warpedWorld)) >> 9) ^ edgeChunk) & 1;
ivec2 q = pos + changed * edgeDir;
q = ivec2(pmod(q.x, u_mapWidth), clamp(q.y, 0, u_maxRow));
uint flags = texelFetch(u_chunkTex, q, 0).a;
if ((flags & 4u) != 0u) return;
if ((flags & 2u) != 0u) ignored = true;
else pos = q;
}
`);
  cut('void engProbe(', 'void engMaterialColor(', `uint engResolveCell(ivec2 w, out uint physicalInfo) {
physicalInfo = engInfoAt(edgeChunk.x, edgeChunk.y);
if ((physicalInfo & 1024u) == 0u || edgeMask == 0u || (edgeRules.x & edgeMask) == 0u) return physicalInfo;
ivec2 q = ivec2(warpedWorld) >> 9;
uint info = engInfoAt(q.x, q.y);
return (info & 1024u) == 0u ? physicalInfo : info;
}
`);
  s = once(s, 'int pwX = fdiv(w.x + u_centerPx, u_worldSizeX);',
    'prepareEdges(w);\nint pwX = fdiv(w.x + u_centerPx, u_worldSizeX);');
  return s;
}
