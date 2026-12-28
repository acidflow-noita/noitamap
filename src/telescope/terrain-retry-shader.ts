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
return ivec3(s.z + u_verticalPlane * 24576, s.w, bottom + u_verticalPlane * 24576);`,
  `if (y >= min(s.z, sourceY) - reach && y < bottom) {
retryIndex = (record - u_mapWidth * 48) >> 1;
return ivec3(s.z + u_verticalPlane * 24576, s.w, bottom + u_verticalPlane * 24576);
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
if (!u_retryBake) liquid = nmLiquidSurface(w, plantRow);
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
  return s;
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
