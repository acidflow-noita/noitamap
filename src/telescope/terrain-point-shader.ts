// Keep the same operations as singleEvaluation. On Windows Firefox, ANGLE
// spends much less time linking the program when density is evaluated in
// the vertex shader. Each point owns exactly one device pixel. Flat integer
// varyings carry the full density bits or an already resolved material.
function split(source: string, anchor: string): [string, string] {
  const parts = source.split(anchor);
  if (parts.length !== 2) throw Error('Review terrain point split near ' + anchor);
  return [parts[0], parts[1]];
}

export function terrainPointShader(source: string) {
  const [helpers, main] = split(source, 'void main() {');
  const [pixel, body] = split(main, 'prepareEdges(w);');
  const [world, engine] = split(body, 'int mat = -1;');
  const [state, solve] = split(engine, 'uint physicalInfo;');
  const [density, finish] = split(solve, 'if (u_retryBake) {\n// Only exact');
  const band = 'if (mat < 0) mat = max(0, engBandSelect(slot, w, density));';
  const protectedAir = 'if (u_materialIdOut) outColor = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);';
  const payload = `
const uint REQUIRE_BAND = 0x40000u;
const uint MINE = 0x80000u;
const uint PROTECTED_AIR = 0x100000u;
`;
  const evaluate = split(split(density, protectedAir).join('v_cell = uvec2(0u, PROTECTED_AIR);'), band).join(`
if (mat < 0) {
  v_cell = uvec2(floatBitsToUint(density), REQUIRE_BAND | uint(slot) | (mine ? MINE : 0u));
  return;
}`);
  const vertex = split(split(helpers, 'out vec4 outColor;').join('vec4 outColor;'),
    'flat in highp ivec3 v_retry;').join(`
layout(location=0) in vec4 a_retryRect;
layout(location=1) in vec3 a_retrySource;
uniform vec2 u_retrySize;
uniform ivec4 u_pointRect;
flat out highp ivec3 v_retry;
flat out highp uvec2 v_cell;`) + payload + `
void main() {
  v_retry = ivec3(0);
  gl_PointSize = 1.0;
  ivec2 size = u_retryBake ? ivec2(a_retryRect.zw) : u_pointRect.zw;
  int row = gl_VertexID / size.x;
  // Liquid support rectangles share one 512-pixel draw. Discard padding
  // before sampling any textures. Mine rectangles use the full 512x512.
  if (row >= size.y) {
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    v_cell = uvec2(0u);
    return;
  }
  vec2 rc = vec2(float(gl_VertexID - row * size.x), float(row)) + vec2(0.5);
  vec2 fragXY;
  if (u_retryBake) {
    fragXY = a_retryRect.xy + rc;
    gl_Position = vec4(fragXY / u_retrySize * 2.0 - 1.0, 0.0, 1.0);
    v_retry = ivec3(a_retrySource);
  } else {
    fragXY = vec2(u_pointRect.xy) + rc;
    gl_Position = vec4(rc / vec2(size) * 2.0 - 1.0, 0.0, 1.0);
  }
${pixel.replaceAll('gl_FragCoord.', 'fragXY.').replace('ivec2(fragXY.xy)', 'ivec2(fragXY)')}
prepareEdges(w);
int mat = -1;
bool mine = false;
if (u_engineTerrain) {
  uint physicalInfo;
  ${evaluate}
}
// A negative material selects authored terrain. The overlay and engine
// deliberately use different rounding rules for the warped chunk.
uint overlay = 0u;
if (mat < 0) {
  ivec2 pos;
  bool ignored;
  overlayBiome(w.x, w.y, pos, ignored);
  overlay = uint(pos.x) | (uint(pos.y) << 16u) | (ignored ? 0x80000000u : 0u);
}
v_cell = uvec2(overlay, uint(mat + 1) | (mine ? MINE : 0u));
}`;

  const overlayCall = 'ivec2 pos;\nbool ignored;\noverlayBiome(w.x, w.y, pos, ignored);';
  const fragment = split(split(helpers, 'flat in highp ivec3 v_retry;').join(
    'flat in highp ivec3 v_retry;\nflat in highp uvec2 v_cell;'), overlayCall).join(`
ivec2 pos = ivec2(int(v_cell.x & 65535u), int((v_cell.x >> 16u) & 32767u));
bool ignored = (v_cell.x & 0x80000000u) != 0u;`) + payload + `
void main() {
${pixel}
${world}
int mat = int(v_cell.y & (REQUIRE_BAND - 1u)) - 1;
${state}
if ((v_cell.y & PROTECTED_AIR) != 0u) {
  ${protectedAir}
  return;
}
mine = (v_cell.y & MINE) != 0u;
if ((v_cell.y & REQUIRE_BAND) != 0u) {
  int slot = int(v_cell.y & 255u);
  mat = max(0, engBandSelect(slot, w, uintBitsToFloat(v_cell.x)));
}
if (u_retryBake) {
// Only exact${finish}`;
  return { vertex, fragment };
}
